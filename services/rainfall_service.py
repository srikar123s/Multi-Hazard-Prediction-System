import os
from pathlib import Path
import numpy as np
from scipy.spatial import cKDTree

try:
    import xarray as xr
except ImportError:
    xr = None


ARCHIVE_START = "2018-08-01"
ARCHIVE_END = "2018-08-30"


def load_chirps_subset(
    region: str,
    file_path: str,
    strict_bbox: tuple,
    base_dir: str = ".",
    start_date: str | None = None,
    end_date: str | None = None,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, list[str]]:
    """
    Load clipped Aug-2018 CHIRPS rainfall subset for the target region.
    Optionally slices to [start_date, end_date] within 2018-08-01..2018-08-30.
    Returns (rain_array [T, H, W], lat [H], lon [W], date_labels [T]).
    """
    cache_dir = Path(base_dir) / "outputs"
    cache_dir.mkdir(parents=True, exist_ok=True)
    cache_path = cache_dir / f"{region}_chirps_cache_v2.npz"

    if cache_path.exists():
        data = np.load(cache_path, allow_pickle=False)
        precip = data["precip"]
        lat = data["lat"]
        lon = data["lon"]
    else:
        min_lat, max_lat, min_lon, max_lon = strict_bbox
        pad = 0.25
        full_nc_path = os.path.join(base_dir, file_path) if not os.path.isabs(file_path) else file_path

        if xr is None or not os.path.exists(full_nc_path):
            raise FileNotFoundError(f"CHIRPS NetCDF dataset not found: {full_nc_path}")

        with xr.open_dataset(full_nc_path) as ds:
            rain = ds.sel(
                time=slice(ARCHIVE_START, ARCHIVE_END),
                latitude=slice(min_lat - pad, max_lat + pad),
                longitude=slice(min_lon - pad, max_lon + pad),
            )
            precip = np.nan_to_num(rain["precip"].values, nan=0.0).astype(np.float32)
            lat = rain.latitude.values.astype(np.float32)
            lon = rain.longitude.values.astype(np.float32)

        np.savez_compressed(cache_path, precip=precip, lat=lat, lon=lon)

    t_len = precip.shape[0]
    all_dates = [f"2018-08-{d + 1:02d}" for d in range(t_len)]

    i0 = 0
    i1 = t_len
    if start_date and start_date in all_dates:
        i0 = all_dates.index(start_date)
    if end_date and end_date in all_dates:
        i1 = all_dates.index(end_date) + 1
    if i1 <= i0:
        i1 = min(t_len, i0 + 1)

    return precip[i0:i1], lat, lon, all_dates[i0:i1]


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
