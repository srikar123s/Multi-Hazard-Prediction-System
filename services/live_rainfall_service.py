from datetime import datetime, timezone
import time
import numpy as np
import requests
import urllib3
from scipy.spatial import cKDTree

urllib3.disable_warnings(urllib3.exceptions.InsecureRequestWarning)

_LIVE_CACHE = {}
_CACHE_TTL_SEC = 300.0


def fetch_live_rainfall_grid(
    region: str,
    strict_bbox: tuple,
    cell_lon: np.ndarray,
    cell_lat: np.ndarray,
) -> tuple[np.ndarray, np.ndarray, dict]:
    """
    Data Acquisition Layer (106) - Live Environmental Stream:
    Queries a 3x3 spatial station grid across the region from Open-Meteo
    (past 5 days antecedent precipitation + 48h forecast + live soil moisture + temp)
    in a single batched request, then maps spatially to all terrain graph nodes.

    Returns (rain_steps [T, N], live_soil_moisture [N], metadata_dict).
    """
    now = time.time()
    cached = _LIVE_CACHE.get(region)
    if cached and (now - cached["ts"]) < _CACHE_TTL_SEC:
        series_3x3, soil_3x3, pts_latlon, meta = cached["data"]
        tree = cKDTree(pts_latlon)
        _, idx = tree.query(np.column_stack((cell_lat, cell_lon)))
        return series_3x3[:, idx].astype(np.float32), soil_3x3[idx].astype(np.float32), meta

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

    source = "open-meteo-live"
    series_list = []
    soil_vals = []
    temp_vals = []

    for attempt in range(2):
        try:
            resp = requests.get(url, params=params, timeout=6, verify=False)
            resp.raise_for_status()
            payload = resp.json()
            if isinstance(payload, dict):
                payload = [payload]

            for item in payload:
                hourly_obj = item.get("hourly", {})
                precip = np.array(
                    [0.0 if v is None else float(v) for v in hourly_obj.get("precipitation", [])],
                    dtype=np.float32,
                )
                if len(precip) < 168:
                    precip = np.pad(precip, (0, 168 - len(precip)))
                else:
                    precip = precip[:168]
                series_list.append(precip)

                sm_arr = [v for v in hourly_obj.get("soil_moisture_0_to_7cm", []) if v is not None]
                soil_vals.append(float(sm_arr[-1]) if sm_arr else 0.25)

                t_arr = [v for v in hourly_obj.get("temperature_2m", []) if v is not None]
                temp_vals.append(float(t_arr[-1]) if t_arr else 18.0)
            break
        except Exception as exc:
            if attempt == 1:
                source = f"offline-fallback ({type(exc).__name__})"
            else:
                time.sleep(0.35)

    if len(series_list) != len(sample_lats):
        # Fallback if offline
        t = np.arange(14, dtype=np.float32)
        base_pulse = 5.0 + 9.0 * np.exp(-0.5 * ((t - 7.0) / 3.0) ** 2)
        series_3x3 = np.stack([
            base_pulse * (0.85 + 0.06 * i) for i in range(len(sample_lats))
        ], axis=1).astype(np.float32)
        soil_3x3 = np.full(len(sample_lats), 0.25, dtype=np.float32)
        temp_vals = [18.0] * len(sample_lats)
    else:
        # Aggregate 168 hourly values (7 days) into 14 12-hour steps
        raw = np.stack(series_list, axis=1)  # (168, 9)
        series_3x3 = raw.reshape(14, 12, -1).sum(axis=1).astype(np.float32)
        soil_3x3 = np.clip(np.array(soil_vals, dtype=np.float32), 0.0, 0.8)

    station_totals = np.sum(series_3x3, axis=0)
    stations = [
        {
            "id": i + 1,
            "lat": round(float(sample_lats[i]), 2),
            "lon": round(float(sample_lons[i]), 2),
            "total_mm": round(float(station_totals[i]), 1),
            "soil_moisture": round(float(soil_3x3[i]), 3),
            "temp_c": round(float(temp_vals[i]), 1),
        }
        for i in range(len(sample_lats))
    ]

    meta = {
        "source": source,
        "window": "Past 5d + 48h Forecast",
        "steps": int(series_3x3.shape[0]),
        "mean_total_mm": round(float(np.mean(station_totals)), 2),
        "max_total_mm": round(float(np.max(station_totals)), 2),
        "mean_soil_moisture": round(float(np.mean(soil_3x3)), 3),
        "mean_temp_c": round(float(np.mean(temp_vals)), 1),
        "synced_utc": datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC"),
        "stations": stations,
    }
    _LIVE_CACHE[region] = {"ts": now, "data": (series_3x3, soil_3x3, pts_latlon, meta)}

    tree = cKDTree(pts_latlon)
    _, idx = tree.query(np.column_stack((cell_lat, cell_lon)))
    return series_3x3[:, idx].astype(np.float32), soil_3x3[idx].astype(np.float32), meta
