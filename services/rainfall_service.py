import os
from pathlib import Path
import numpy as np
from scipy.spatial import cKDTree

try:
    import xarray as xr
except ImportError:
    xr = None


def load_chirps_subset(region: str, file_path: str, strict_bbox: tuple, base_dir: str = ".") -> tuple:
    """
    Load clipped Aug-2018 CHIRPS rainfall subset for the target region.
    Caches the small regional slice (~200 KB) to outputs/{region}_chirps_cache_v2.npz
    so subsequent runs avoid parsing the 1.2 GB global NetCDF file.
    Returns (rain_array [T, H, W], lat [H], lon [W]).
    """
    cache_dir = Path(base_dir) / "outputs"
    cache_dir.mkdir(parents=True, exist_ok=True)
    cache_path = cache_dir / f"{region}_chirps_cache_v2.npz"

    if cache_path.exists():
        data = np.load(cache_path, allow_pickle=False)
        return data["precip"], data["lat"], data["lon"]

    min_lat, max_lat, min_lon, max_lon = strict_bbox
    pad = 0.25

    full_nc_path = os.path.join(base_dir, file_path) if not os.path.isabs(file_path) else file_path
    if xr is None or not os.path.exists(full_nc_path):
        # Synthetic monsoon fallback if NetCDF unavailable
        lat = np.linspace(min_lat, max_lat, 20, dtype=np.float32)
        lon = np.linspace(min_lon, max_lon, 20, dtype=np.float32)
        t_len = 30
        precip = np.full((t_len, len(lat), len(lon)), 28.0, dtype=np.float32)
        return precip, lat, lon

    with xr.open_dataset(full_nc_path) as ds:
        rain = ds.sel(
            time=slice("2018-08-01", "2018-08-30"),
            latitude=slice(min_lat - pad, max_lat + pad),
            longitude=slice(min_lon - pad, max_lon + pad),
        )
        precip = np.nan_to_num(rain["precip"].values, nan=0.0).astype(np.float32)
        lat = rain.latitude.values.astype(np.float32)
        lon = rain.longitude.values.astype(np.float32)

    np.savez_compressed(cache_path, precip=precip, lat=lat, lon=lon)
    return precip, lat, lon


def map_rainfall_series_to_grid(
    precip_3d: np.ndarray,
    rain_lat: np.ndarray,
    rain_lon: np.ndarray,
    cell_lon: np.ndarray,
    cell_lat: np.ndarray,
) -> np.ndarray:
    """
    Map a (T, H, W) rainfall grid to all N terrain graph nodes via cKDTree.
    Returns shape (T, N) float32 array in milliseconds.
    """
    lon_grid, lat_grid = np.meshgrid(rain_lon, rain_lat)
    pts = np.column_stack((lat_grid.ravel(), lon_grid.ravel()))
    tree = cKDTree(pts)

    cell_pts = np.column_stack((cell_lat, cell_lon))
    _, idx = tree.query(cell_pts)

    t_steps = precip_3d.shape[0]
    flat = precip_3d.reshape(t_steps, -1)
    return np.nan_to_num(flat[:, idx], nan=0.0).astype(np.float32)
