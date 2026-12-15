import numpy as np
from pyproj import Transformer
from shapely import contains_xy
from shapely.geometry import Polygon

from core.terrain import sample_terrain_attributes


INDIA_MAINLAND_POLYGON = Polygon([
    (68.1, 23.9), (68.4, 22.0), (69.1, 20.5), (70.3, 19.0), (71.6, 17.2),
    (72.5, 15.5), (73.3, 13.8), (74.0, 12.0), (75.3, 10.2), (76.8, 8.4),
    (78.4, 8.1), (79.8, 9.0), (80.8, 10.5), (81.3, 12.4), (81.8, 14.3),
    (82.5, 16.2), (83.6, 18.2), (85.2, 20.1), (86.8, 21.7), (88.3, 22.5),
    (89.8, 22.4), (91.4, 23.2), (92.8, 24.7), (94.3, 26.4), (95.5, 27.8),
    (96.6, 28.7), (96.9, 29.5), (95.2, 29.9), (93.5, 28.8), (91.8, 27.9),
    (90.0, 27.4), (88.2, 27.7), (86.4, 28.4), (84.7, 29.2), (82.7, 30.4),
    (80.8, 31.2), (78.8, 32.3), (77.1, 33.2), (75.3, 34.1), (73.6, 34.8),
    (72.2, 34.8), (71.1, 33.5), (70.5, 31.8), (69.7, 30.4), (69.0, 28.9),
    (68.5, 27.2), (68.2, 25.5), (68.1, 23.9),
])


def generate_base_grid(terrain_bundle: dict, resolution_m: float | None = None) -> dict:
    """
    Grid Generation Module (102):
    Vectorized partitioning of the terrain region into spatial units,
    filtering out invalid DEM / ocean / out-of-region cells.
    """
    res = float(resolution_m or terrain_bundle["base_res_m"])
    minx, miny, maxx, maxy = terrain_bundle["bounds"]

    xs_edges = np.arange(minx, maxx, res, dtype=np.float64)
    ys_edges = np.arange(miny, maxy, res, dtype=np.float64)

    gx, gy = np.meshgrid(xs_edges, ys_edges)
    gx = gx.ravel()
    gy = gy.ravel()

    cx = gx + 0.5 * res
    cy = gy + 0.5 * res

    # Vectorized CRS conversion to WGS84 for strict region & India boundary filtering
    transformer = Transformer.from_crs(terrain_bundle["crs"], "EPSG:4326", always_xy=True)
    lon, lat = transformer.transform(cx, cy)

    min_lat, max_lat, min_lon, max_lon = terrain_bundle["strict_bbox"]
    in_bbox = (
        (lat >= min_lat) & (lat <= max_lat) &
        (lon >= min_lon) & (lon <= max_lon)
    )
    in_india = contains_xy(INDIA_MAINLAND_POLYGON, lon, lat)

    attrs = sample_terrain_attributes(terrain_bundle, cx, cy)
    elev = attrs["elevation"]
    valid_dem = np.isfinite(elev) & (elev > 0.5) & (elev < 8900.0)

    mask = in_bbox & in_india & valid_dem
    if not np.any(mask):
        mask = in_bbox & valid_dem

    n = int(np.sum(mask))
    return {
        "cell_id": np.arange(n, dtype=np.int32),
        "parent_id": np.full(n, -1, dtype=np.int32),
        "level": np.zeros(n, dtype=np.int8),
        "res_m": np.full(n, res, dtype=np.float32),
        "minx": gx[mask],
        "miny": gy[mask],
        "maxx": gx[mask] + res,
        "maxy": gy[mask] + res,
        "cx": cx[mask],
        "cy": cy[mask],
        "lon": lon[mask].astype(np.float32),
        "lat": lat[mask].astype(np.float32),
        "elevation": elev[mask],
        "slope": attrs["slope"][mask],
        "curvature": attrs["curvature"][mask],
        "flow_acc": attrs["flow_acc"][mask],
        "resistance": attrs["resistance"][mask],
        "crs": terrain_bundle["crs"],
    }
