from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import time
import numpy as np
import requests
from scipy.spatial import cKDTree

_LIVE_CACHE = {}
_CACHE_TTL_SEC = 300.0


def _state_dir() -> Path:
    configured = Path(os.environ.get("STATE_STORE_DIR", "outputs/state"))
    if not configured.is_absolute():
        configured = Path(__file__).resolve().parent.parent / configured
    d = configured
    d.mkdir(parents=True, exist_ok=True)
    return d


def _persist_live_cache(region: str, ts: float, series_3x3: np.ndarray, soil_3x3: np.ndarray, pts: np.ndarray, meta: dict):
    path = _state_dir() / f"live_cache_{region}.json"
    with open(path, "w", encoding="utf-8") as f:
        json.dump({
            "ts": ts,
            "series_3x3": series_3x3.tolist(),
            "soil_3x3": soil_3x3.tolist(),
            "pts_latlon": pts.tolist(),
            "meta": meta,
        }, f)


def _load_persisted_live_cache(region: str):
    path = _state_dir() / f"live_cache_{region}.json"
    if not path.exists():
        return None
    with open(path, "r", encoding="utf-8") as f:
        d = json.load(f)
    return {
        "ts": float(d["ts"]),
        "data": (
            np.array(d["series_3x3"], dtype=np.float32),
            np.array(d["soil_3x3"], dtype=np.float32),
            np.array(d["pts_latlon"], dtype=np.float64),
            d["meta"],
        ),
    }


def fetch_live_rainfall_grid(
    region: str,
    strict_bbox: tuple,
    cell_lon: np.ndarray,
    cell_lat: np.ndarray,
    force_refresh: bool = False,
) -> tuple[np.ndarray, np.ndarray, dict]:
    """
    Data Acquisition Layer (Module 106) - Genuine Live Data Verification:
    Queries Open-Meteo for a 3x3 spatial station grid across the region
    (past 5 days weather-model analysis + 48h forecast, hourly precipitation,
    soil_moisture_0_to_7cm, temperature_2m).

    Never silently substitutes synthetic data on API failure:
    - Fresh retrieval -> freshness = "fresh" (Green)
    - Valid cached retrieval -> freshness = "cached" (Amber)
    - API failure with prior cache -> freshness = "cached" with error_detail (Amber)
    - API failure with no cache -> raises RuntimeError (Red)
    """
    now = time.time()
    cached = _LIVE_CACHE.get(region) or _load_persisted_live_cache(region)
    if cached:
        _LIVE_CACHE[region] = cached
    if not force_refresh and cached and (now - cached["ts"]) < _CACHE_TTL_SEC:
        series_3x3, soil_3x3, pts_latlon, meta = cached["data"]
        meta_copy = {
            **meta,
            "freshness": "cached",
            "cache_status": "hit",
            "age_seconds": int(now - cached["ts"]),
        }
        tree = cKDTree(pts_latlon)
        _, idx = tree.query(np.column_stack((cell_lat, cell_lon)))
        return series_3x3[:, idx].astype(np.float32), soil_3x3[idx].astype(np.float32), meta_copy

    min_lat, max_lat, min_lon, max_lon = strict_bbox
    lats = np.linspace(min_lat + 0.15 * (max_lat - min_lat), max_lat - 0.15 * (max_lat - min_lat), 3)
    lons = np.linspace(min_lon + 0.15 * (max_lon - min_lon), max_lon - 0.15 * (max_lon - min_lon), 3)
    lon_g, lat_g = np.meshgrid(lons, lats)
    sample_lats = lat_g.ravel()
    sample_lons = lon_g.ravel()
    pts_latlon = np.column_stack((sample_lats, sample_lons))

    url = "https://api.open-meteo.com/v1/forecast"
    params = {
        "latitude": ",".join(f"{v:.4f}" for v in sample_lats),
        "longitude": ",".join(f"{v:.4f}" for v in sample_lons),
        "hourly": "precipitation,soil_moisture_0_to_7cm,temperature_2m",
        "past_days": 5,
        "forecast_days": 2,
        "timezone": "auto",
    }

    series_list = []
    soil_vals = []
    temp_vals = []
    latest_precip_vals = []
    data_timestamp = None
    last_error = None

    for attempt in range(2):
        try:
            resp = requests.get(url, params=params, timeout=7)
            resp.raise_for_status()
            payload = resp.json()
            if isinstance(payload, dict):
                payload = [payload]

            if len(payload) != len(sample_lats):
                raise ValueError(f"Expected {len(sample_lats)} station payloads, got {len(payload)}")

            series_list.clear()
            soil_vals.clear()
            temp_vals.clear()
            latest_precip_vals.clear()
            valid_station_flags = []

            for item in payload:
                hourly_obj = item.get("hourly", {})
                times = hourly_obj.get("time", [])
                if times and data_timestamp is None:
                    data_timestamp = times[-1]

                raw_precip = hourly_obj.get("precipitation", [])
                has_valid_precip = any(v is not None for v in raw_precip) if raw_precip else False
                valid_station_flags.append(has_valid_precip)

                precip = np.array(
                    [0.0 if v is None else float(v) for v in raw_precip],
                    dtype=np.float32,
                )
                if len(precip) < 168:
                    precip = np.pad(precip, (0, 168 - len(precip)))
                else:
                    precip = precip[:168]
                series_list.append(precip)

                # Latest non-null values (around hour index 120 = current analysis)
                cur_idx = min(119, len(raw_precip) - 1) if raw_precip else 0
                latest_precip_vals.append(float(raw_precip[cur_idx] or 0.0) if raw_precip else 0.0)

                sm_arr = [v for v in hourly_obj.get("soil_moisture_0_to_7cm", []) if v is not None]
                soil_vals.append(float(sm_arr[-1]) if sm_arr else 0.25)

                t_arr = [v for v in hourly_obj.get("temperature_2m", []) if v is not None]
                temp_vals.append(float(t_arr[-1]) if t_arr else 18.0)

            locations_ok = int(sum(1 for ok in valid_station_flags if ok))
            locations_failed = int(len(valid_station_flags) - locations_ok)
            last_error = None
            break
        except Exception as exc:
            last_error = f"{type(exc).__name__}: {exc}"
            if attempt == 0:
                time.sleep(0.35)

    if last_error is not None:
        if cached:
            series_3x3, soil_3x3, cached_pts, cached_meta = cached["data"]
            meta_fallback = {
                **cached_meta,
                "freshness": "cached",
                "cache_status": "stale-fallback",
                "api_status": "degraded",
                "error_detail": last_error,
                "age_seconds": int(now - cached["ts"]),
            }
            tree = cKDTree(cached_pts)
            _, idx = tree.query(np.column_stack((cell_lat, cell_lon)))
            return series_3x3[:, idx].astype(np.float32), soil_3x3[idx].astype(np.float32), meta_fallback

        raise RuntimeError(
            f"Live weather API (Open-Meteo) failed and no cached data is available: {last_error}"
        )

    # Aggregate 168 hourly values (7 days) into 14 12-hour steps
    raw = np.stack(series_list, axis=1)  # (168, 9)
    series_3x3 = raw.reshape(14, 12, -1).sum(axis=1).astype(np.float32)
    soil_3x3 = np.clip(np.array(soil_vals, dtype=np.float32), 0.0, 0.8)

    station_totals = np.sum(series_3x3, axis=0)
    stations = [
        {
            "id": i + 1,
            "lat": round(float(sample_lats[i]), 3),
            "lon": round(float(sample_lons[i]), 3),
            "total_mm": round(float(station_totals[i]), 2),
            "latest_mm_h": round(float(latest_precip_vals[i]), 2),
            "soil_moisture": round(float(soil_3x3[i]), 3),
            "temp_c": round(float(temp_vals[i]), 1),
        }
        for i in range(len(sample_lats))
    ]

    now_utc = datetime.now(timezone.utc)
    next_refresh = now_utc + timedelta(seconds=int(_CACHE_TTL_SEC))

    # Build 7-day daily chart series (mean across the 9 stations)
    daily_means = raw.reshape(7, 24, -1).sum(axis=1).mean(axis=1)
    daily_labels = [f"Day {i - 4:+d}" if i < 5 else f"Forecast +{i - 4}d" for i in range(7)]

    meta = {
        "provider": "Open-Meteo",
        "source": "open-meteo-live",
        "data_type": "Weather-model analysis (past 5d) + forecast (48h) — gridded model sampling points, not physical gauges",
        "region": region,
        "window": "Past 5d + 48h Forecast",
        "units": "mm",
        "steps": int(series_3x3.shape[0]),
        "locations_ok": locals().get("locations_ok", len(sample_lats)),
        "locations_failed": locals().get("locations_failed", 0),
        "requested_coords": [[round(float(la), 3), round(float(lo), 3)] for la, lo in pts_latlon],
        "data_timestamp": data_timestamp or now_utc.strftime("%Y-%m-%dT%H:00"),
        "synced_utc": now_utc.strftime("%Y-%m-%d %H:%M:%S UTC"),
        "next_refresh_utc": next_refresh.strftime("%Y-%m-%d %H:%M:%S UTC"),
        "freshness": "fresh" if locals().get("locations_failed", 0) == 0 else "cached",
        "cache_status": "miss",
        "api_status": "connected" if locals().get("locations_failed", 0) == 0 else "partial",
        "age_seconds": 0,
        "latest_rainfall_mm": round(float(np.mean(latest_precip_vals)), 2),
        "mean_total_mm": round(float(np.mean(station_totals)), 2),
        "max_total_mm": round(float(np.max(station_totals)), 2),
        "mean_soil_moisture": round(float(np.mean(soil_3x3)), 3),
        "mean_temp_c": round(float(np.mean(temp_vals)), 1),
        "daily_series": [
            {"label": lbl, "mm": round(float(val), 2)}
            for lbl, val in zip(daily_labels, daily_means)
        ],
        "stations": stations,
    }
    _LIVE_CACHE[region] = {"ts": now, "data": (series_3x3, soil_3x3, pts_latlon, meta)}
    _persist_live_cache(region, now, series_3x3, soil_3x3, pts_latlon, meta)

    tree = cKDTree(pts_latlon)
    _, idx = tree.query(np.column_stack((cell_lat, cell_lon)))
    return series_3x3[:, idx].astype(np.float32), soil_3x3[idx].astype(np.float32), meta
