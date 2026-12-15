import os
from pathlib import Path
import numpy as np
import rasterio
from rasterio.transform import Affine
from pyproj import Transformer

from core.reproject import reproject_to_utm


REGION_CONFIG = {
    "western_ghats": {
        "name": "Western Ghats",
        "dem": "data/3dem/western_ghats_dem.tif",
        "utm": "data/dem/wg_utm_small.tif",
        "flow": "data/dem/wg_flow.npy",
        "rainfall": "data/rainfall/chirps-v2.0.2018.days_p05.nc",
        "lat": 10.0,
        "lon": 75.5,
        "strict_bbox": (8.0, 21.5, 73.0, 78.8),  # (min_lat, max_lat, min_lon, max_lon)
        "base_res_m": 8000.0,
    },
    "assam": {
        "name": "Assam",
        "dem": "data/3dem/assam_small.tif",
        "utm": "data/dem/assam_utm_small.tif",
        "flow": "data/dem/assam_flow.npy",
        "rainfall": "data/rainfall/chirps-v2.0.2018.days_p05.nc",
        "lat": 25.0,
        "lon": 90.0,
        "strict_bbox": (24.0, 28.8, 89.5, 96.5),
        "base_res_m": 7000.0,
    },
    "uttarakhand": {
        "name": "Uttarakhand",
        "dem": "data/3dem/uttarakhand_dem_small.tif",
        "utm": "data/dem/uk_utm_small.tif",
        "flow": "data/dem/uk_flow.npy",
        "rainfall": "data/rainfall/chirps-v2.0.2018.days_p05.nc",
        "lat": 30.0,
        "lon": 80.0,
        "strict_bbox": (28.4, 31.6, 77.0, 81.5),
        "base_res_m": 5000.0,
    },
}


def compute_slope(dem: np.ndarray, transform: Affine) -> np.ndarray:
    """Compute terrain slope in degrees from a DEM array and affine transform."""
    x_res = abs(float(transform.a))
    y_res = abs(float(transform.e))

    clean_dem = np.where(np.isfinite(dem), dem, 0.0)
    dzdx = np.gradient(clean_dem, axis=1) / max(x_res, 1e-3)
    dzdy = np.gradient(clean_dem, axis=0) / max(y_res, 1e-3)

    slope_rad = np.arctan(np.sqrt(dzdx * dzdx + dzdy * dzdy))
    return np.degrees(slope_rad).astype(np.float32)


def compute_curvature(dem: np.ndarray) -> np.ndarray:
    """Compute Laplacian terrain curvature from DEM."""
    clean_dem = np.where(np.isfinite(dem), dem, 0.0)
    dzdx = np.gradient(clean_dem, axis=1)
    dzdy = np.gradient(clean_dem, axis=0)
    d2zdx2 = np.gradient(dzdx, axis=1)
    d2zdy2 = np.gradient(dzdy, axis=0)
    return (d2zdx2 + d2zdy2).astype(np.float32)


def compute_terrain_resistance(slope: np.ndarray, curvature: np.ndarray, dem: np.ndarray) -> np.ndarray:
    """Estimate spatially varying terrain resistance (shear/cover proxy) per [0101]/[0111]."""
    valid = np.isfinite(dem) & (dem > -100.0)
    s_max = float(np.percentile(slope[valid], 98)) if np.any(valid) else 45.0
    norm_slope = np.clip(slope / max(s_max, 1.0), 0.0, 1.0)
    # Concave hollows (negative curvature) collect moisture and have lower resistance
    concavity = np.clip(-curvature / (np.std(curvature[valid]) + 1e-5), 0.0, 1.5) if np.any(valid) else 0.0
    resistance = 1.45 - 0.55 * norm_slope - 0.25 * (concavity / 1.5)
    return np.clip(resistance, 0.45, 1.85).astype(np.float32)


def sample_raster_at_points(raster: np.ndarray, transform: Affine, xs: np.ndarray, ys: np.ndarray) -> np.ndarray:
    """Vectorized nearest-pixel sampling from an array using an affine transform."""
    inv_transform = ~transform
    cols, rows = inv_transform * (xs, ys)
    rows_i = np.clip(np.round(rows).astype(np.int32), 0, raster.shape[0] - 1)
    cols_i = np.clip(np.round(cols).astype(np.int32), 0, raster.shape[1] - 1)
    return raster[rows_i, cols_i]


def sample_terrain_attributes(bundle: dict, xs: np.ndarray, ys: np.ndarray) -> dict:
    """Sample elevation, slope, curvature, flow_acc, and resistance at UTM coordinates."""
    t = bundle["transform"]
    return {
        "elevation": sample_raster_at_points(bundle["dem"], t, xs, ys).astype(np.float32),
        "slope": sample_raster_at_points(bundle["slope"], t, xs, ys).astype(np.float32),
        "curvature": sample_raster_at_points(bundle["curvature"], t, xs, ys).astype(np.float32),
        "flow_acc": sample_raster_at_points(bundle["flow_acc"], t, xs, ys).astype(np.float32),
        "resistance": sample_raster_at_points(bundle["resistance"], t, xs, ys).astype(np.float32),
    }


def load_region_terrain_bundle(region: str, base_dir: str = ".") -> dict:
    """Load (or build and cache) a clipped, high-speed terrain raster bundle for a region."""
    if region not in REGION_CONFIG:
        raise ValueError(f"Unknown region: {region}")

    cfg = REGION_CONFIG[region]
    cache_dir = Path(base_dir) / "outputs"
    cache_dir.mkdir(parents=True, exist_ok=True)
    cache_path = cache_dir / f"{region}_fast_raster_v2.npz"

    if cache_path.exists():
        data = np.load(cache_path, allow_pickle=False)
        t_vals = data["transform"]
        transform = Affine(t_vals[0], t_vals[1], t_vals[2], t_vals[3], t_vals[4], t_vals[5])
        return {
            "region": region,
            "dem": data["dem"],
            "slope": data["slope"],
            "curvature": data["curvature"],
            "flow_acc": data["flow_acc"],
            "resistance": data["resistance"],
            "transform": transform,
            "bounds": tuple(float(v) for v in data["bounds"]),
            "crs": str(data["crs"].item()),
            "nodata": float(data["nodata"].item()) if not np.isnan(data["nodata"].item()) else None,
            "base_res_m": float(cfg["base_res_m"]),
            "strict_bbox": cfg["strict_bbox"],
        }

    input_dem = os.path.join(base_dir, cfg["dem"])
    utm_dem = os.path.join(base_dir, cfg["utm"])
    flow_path = os.path.join(base_dir, cfg["flow"])

    if not os.path.exists(utm_dem):
        reproject_to_utm(input_dem, utm_dem)

    with rasterio.open(utm_dem) as src:
        tr = Transformer.from_crs("EPSG:4326", src.crs, always_xy=True)
        min_lat, max_lat, min_lon, max_lon = cfg["strict_bbox"]
        xs, ys = tr.transform(
            [min_lon, max_lon, min_lon, max_lon],
            [min_lat, min_lat, max_lat, max_lat],
        )

        # Intersect strict UTM box with actual DEM raster bounds
        left = max(src.bounds.left, min(xs))
        right = min(src.bounds.right, max(xs))
        bottom = max(src.bounds.bottom, min(ys))
        top = min(src.bounds.top, max(ys))

        window = rasterio.windows.from_bounds(left, bottom, right, top, src.transform)
        window = window.round_offsets().round_lengths()

        row0 = max(0, int(window.row_off))
        col0 = max(0, int(window.col_off))
        row1 = min(src.height, int(window.row_off + window.height))
        col1 = min(src.width, int(window.col_off + window.width))

        win_h = max(1, row1 - row0)
        win_w = max(1, col1 - col0)

        # Downsample window only if larger than 1100 px on an edge for fast sub-second loading
        max_dim = max(win_h, win_w)
        step = max(1, int(np.ceil(max_dim / 1100.0)))

        sub_win = rasterio.windows.Window(col0, row0, col1 - col0, row1 - row0)
        out_h = max(2, win_h // step)
        out_w = max(2, win_w // step)

        dem = src.read(
            1,
            window=sub_win,
            out_shape=(out_h, out_w),
            resampling=rasterio.enums.Resampling.average,
        ).astype(np.float32)

        win_transform = src.window_transform(sub_win)
        transform = win_transform * Affine.scale(
            (col1 - col0) / float(out_w),
            (row1 - row0) / float(out_h),
        )

        nodata = src.nodata
        if nodata is not None:
            dem = np.where(dem == nodata, np.nan, dem)

        # Slice flow accumulation via memmap (zero full-file RAM spike)
        if os.path.exists(flow_path):
            flow_mmap = np.load(flow_path, mmap_mode="r")
            row_idx = np.linspace(row0, row1 - 1, out_h).astype(np.int32)
            col_idx = np.linspace(col0, col1 - 1, out_w).astype(np.int32)
            flow_acc = flow_mmap[np.ix_(row_idx, col_idx)].astype(np.float32)
        else:
            from core.hydrology import compute_flow_accumulation
            full_flow = compute_flow_accumulation(utm_dem)
            np.save(flow_path, full_flow)
            row_idx = np.linspace(row0, row1 - 1, out_h).astype(np.int32)
            col_idx = np.linspace(col0, col1 - 1, out_w).astype(np.int32)
            flow_acc = full_flow[np.ix_(row_idx, col_idx)].astype(np.float32)

        slope = compute_slope(dem, transform)
        curvature = compute_curvature(dem)
        resistance = compute_terrain_resistance(slope, curvature, dem)
        bounds = (float(left), float(bottom), float(right), float(top))
        crs_str = str(src.crs)

    t_arr = np.array(
        [transform.a, transform.b, transform.c, transform.d, transform.e, transform.f],
        dtype=np.float64,
    )
    nodata_val = np.float32(np.nan if nodata is None else nodata)

    np.savez_compressed(
        cache_path,
        dem=dem,
        slope=slope,
        curvature=curvature,
        flow_acc=flow_acc,
        resistance=resistance,
        transform=t_arr,
        bounds=np.array(bounds, dtype=np.float64),
        crs=np.array(crs_str),
        nodata=nodata_val,
    )

    return {
        "region": region,
        "dem": dem,
        "slope": slope,
        "curvature": curvature,
        "flow_acc": flow_acc,
        "resistance": resistance,
        "transform": transform,
        "bounds": bounds,
        "crs": crs_str,
        "nodata": nodata,
        "base_res_m": float(cfg["base_res_m"]),
        "strict_bbox": cfg["strict_bbox"],
    }


def compute_mean_slope_per_cell(grid, slope_raster, transform):
    return sample_raster_at_points(slope_raster, transform, grid["cx"], grid["cy"])


def compute_mean_elevation_per_cell(grid, dem, transform):
    return sample_raster_at_points(dem, transform, grid["cx"], grid["cy"])
