import time
import numpy as np
import requests
import urllib3
from scipy.spatial import cKDTree

urllib3.disable_warnings(urllib3.exceptions.InsecureRequestWarning)

_LIVE_CACHE = {}
_CACHE_TTL_SEC = 600.0


def fetch_live_rainfall_grid(
    region: str,
    strict_bbox: tuple,
    cell_lon: np.ndarray,
    cell_lat: np.ndarray,
) -> tuple[np.ndarray, dict]:
    """
    Data Acquisition Layer (106) - Live Environmental Input:
    Fetches a 3x3 spatial grid of 72-hour precipitation forecasts across the region
    from Open-Meteo in a single batched HTTP call, then maps spatially to all nodes.
    Returns (rain_steps [T, N], metadata_dict).
    """
    now = time.time()
    cached = _LIVE_CACHE.get(region)
    if cached and (now - cached["ts"]) < _CACHE_TTL_SEC:
        series_3x3, pts_latlon, meta = cached["data"]
        tree = cKDTree(pts_latlon)
        _, idx = tree.query(np.column_stack((cell_lat, cell_lon)))
        return series_3x3[:, idx].astype(np.float32), meta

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
        "hourly": "precipitation",
        "forecast_days": 2,
    }

    source = "open-meteo-live"
    series_list = []

    for attempt in range(2):
        try:
            resp = requests.get(url, params=params, timeout=5, verify=False)
            resp.raise_for_status()
            payload = resp.json()
            if isinstance(payload, dict):
                payload = [payload]

            for item in payload:
                hourly = np.array(item.get("hourly", {}).get("precipitation", []), dtype=np.float32)
                hourly = np.nan_to_num(hourly[:48], nan=0.0)
                if len(hourly) < 48:
                    hourly = np.pad(hourly, (0, 48 - len(hourly)))
                series_list.append(hourly)
            break
        except Exception as exc:
            if attempt == 1:
                source = f"offline-fallback ({type(exc).__name__})"
            else:
                time.sleep(0.4)

    if len(series_list) != len(sample_lats):
        # Clean deterministic spatial fallback if Open-Meteo is unreachable
        t = np.arange(24, dtype=np.float32)
        base_pulse = 6.0 + 10.0 * np.exp(-0.5 * ((t - 12.0) / 5.0) ** 2)
        series_3x3 = np.stack([
            base_pulse * (0.85 + 0.08 * i) for i in range(len(sample_lats))
        ], axis=1).astype(np.float32)
    else:
        # Aggregate 48 hours into 16 3-hour steps for clean temporal evolution
        raw = np.stack(series_list, axis=1)  # (48, 9)
        series_3x3 = raw.reshape(16, 3, -1).sum(axis=1).astype(np.float32)  # mm per 3h

    meta = {
        "source": source,
        "steps": int(series_3x3.shape[0]),
        "mean_total_mm": float(np.mean(np.sum(series_3x3, axis=0))),
        "max_total_mm": float(np.max(np.sum(series_3x3, axis=0))),
    }
    _LIVE_CACHE[region] = {"ts": now, "data": (series_3x3, pts_latlon, meta)}

    tree = cKDTree(pts_latlon)
    _, idx = tree.query(np.column_stack((cell_lat, cell_lon)))
    return series_3x3[:, idx].astype(np.float32), meta
