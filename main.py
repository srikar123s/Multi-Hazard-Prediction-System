"""
Adaptive Terrain Graph Multi-Hazard Digital Twin Engine
Implements Indian Patent Application No. 202641065384 A1.
"""

import argparse
from datetime import datetime, timezone
import json
import os
import time
import uuid
from pathlib import Path

import numpy as np
from pyproj import Transformer
from scipy.spatial import cKDTree

from core.terrain import REGION_CONFIG, load_region_terrain_bundle
from core.grid import generate_base_grid
from core.graph import build_downhill_graph
from services.rainfall_service import load_chirps_subset, map_rainfall_series_to_grid
from services.live_rainfall_service import fetch_live_rainfall_grid
from services.state_store import load_live_state, save_live_state
from services.hazard_service import (
    run_temporal_simulation,
    compute_composite_and_probabilities,
    compute_flood_index,
    compute_saturation,
    compute_landslide_stress,
    predict_ml_batch,
)
from services.memory_service import update_memory
from services.refinement_service import adaptive_refine_and_reevaluate


BASE_DIR = Path(__file__).resolve().parent


def write_progress(percent: int, status: str, base_dir: Path = BASE_DIR) -> None:
    try:
        out_dir = base_dir / "outputs"
        out_dir.mkdir(parents=True, exist_ok=True)
        with open(out_dir / "progress.json", "w", encoding="utf-8") as f:
            json.dump({"progress": int(percent), "status": status}, f)
    except Exception:
        pass


def categorize_risk(arr: np.ndarray) -> dict:
    return {
        "low": int(np.sum(arr < 0.25)),
        "medium": int(np.sum((arr >= 0.25) & (arr < 0.50))),
        "high": int(np.sum((arr >= 0.50) & (arr < 0.75))),
        "extreme": int(np.sum(arr >= 0.75)),
    }


def compute_distribution(prob: np.ndarray, bins: int = 20) -> dict:
    """Compute probability histogram and CDF (Patent [0119])."""
    counts, edges = np.histogram(prob, bins=bins, range=(0.0, 1.0))
    total = max(1, len(prob))
    cdf = np.cumsum(counts) / float(total)
    return {
        "bin_edges": [round(float(v), 3) for v in edges],
        "counts": [int(c) for c in counts],
        "cdf": [round(float(c), 4) for c in cdf],
    }


def build_3d_terrain_surface(
    terrain_bundle: dict,
    grid: dict,
    state: dict,
    size: int = 80,
    scenario_states: dict | None = None,
) -> dict:
    """
    Sample real region DEM elevation using bilinear interpolation and map simulated
    hazard probabilities onto a structured (size x size) surface for 3D Digital Twin
    visualization ([0129]).  Upgraded: 80×80 mesh, bilinear DEM sampling, curvature
    field, scenario delta layer, and top flow-ridge polylines.
    """
    minx, miny, maxx, maxy = terrain_bundle["bounds"]
    xs = np.linspace(minx, maxx, size)
    ys = np.linspace(miny, maxy, size)
    gx, gy = np.meshgrid(xs, ys)

    # --- Bilinear DEM interpolation (smoother terrain than nearest-neighbor) ---
    inv_t = ~terrain_bundle["transform"]
    cols_f, rows_f = inv_t * (gx.ravel(), gy.ravel())
    dem = terrain_bundle["dem"].astype(np.float32)
    H, W = dem.shape

    r0 = np.clip(np.floor(rows_f).astype(np.int32), 0, H - 2)
    c0 = np.clip(np.floor(cols_f).astype(np.int32), 0, W - 2)
    dr = np.clip(rows_f - r0, 0.0, 1.0)
    dc = np.clip(cols_f - c0, 0.0, 1.0)

    v00 = dem[r0, c0]
    v01 = dem[r0, c0 + 1]
    v10 = dem[r0 + 1, c0]
    v11 = dem[r0 + 1, c0 + 1]
    # Bilinear blend; treat nodata/negative as 0
    elev_flat = (
        v00 * (1 - dr) * (1 - dc)
        + v01 * (1 - dr) * dc
        + v10 * dr * (1 - dc)
        + v11 * dr * dc
    ).astype(np.float32)
    elev_flat = np.where(np.isfinite(elev_flat) & (elev_flat > 0.0), elev_flat, 0.0)

    # --- Nearest-cell hazard mapping ---
    tree = cKDTree(np.column_stack((grid["cx"], grid["cy"])))
    dists, nn_idx = tree.query(np.column_stack((gx.ravel(), gy.ravel())))
    max_dist = float(np.max(grid["res_m"])) * 1.5
    valid_mask = (dists <= max_dist) & (elev_flat > 0.5)

    def _map_field(arr):
        vals = np.where(valid_mask, arr[nn_idx], np.nan)
        mat = vals.reshape(size, size)
        return [[None if not np.isfinite(v) else round(float(v), 4) for v in row] for row in mat]

    elev_masked = np.where(valid_mask, elev_flat, np.nan).reshape(size, size)
    z_grid = [[None if not np.isfinite(v) else round(float(v), 1) for v in row] for row in elev_masked]

    flow_norm = np.log1p(np.maximum(grid["flow_acc"], 0.0))
    flow_max = max(float(np.nanmax(flow_norm)), 1.0)
    flow_scaled = (flow_norm / flow_max).astype(np.float32)

    slope_scaled = np.clip(grid["slope"] / 60.0, 0.0, 1.0).astype(np.float32)

    # Curvature: normalise to [0, 1]; positive = convex ridge, negative = concave channel
    curv = grid.get("curvature", np.zeros(len(grid["cx"]), dtype=np.float32))
    curv_abs_max = max(float(np.nanmax(np.abs(curv))), 1e-6)
    curv_scaled = np.clip((curv / curv_abs_max + 1.0) * 0.5, 0.0, 1.0).astype(np.float32)

    # --- Scenario delta (heavy rain risk − normal rain risk, clamped to [0,1]) ---
    scenario_delta_field = None
    if scenario_states is not None:
        normal_p = scenario_states.get("normal_prob")
        heavy_p = scenario_states.get("heavy_prob")
        if normal_p is not None and heavy_p is not None:
            delta = np.clip(heavy_p - normal_p, 0.0, 1.0).astype(np.float32)
            scenario_delta_field = _map_field(delta)

    # --- Top flow-ridge polylines for the flow corridor 3D layer ---
    # Pick the top-N cells by flow accumulation and emit their (x_km, y_km, elev) coords
    # grouped into continuous ridge segments by sorting along each row's flow direction.
    flow_acc = np.maximum(grid["flow_acc"], 0.0)
    flow_thresh = float(np.percentile(flow_acc, 85))
    ridge_mask = flow_acc >= flow_thresh
    ridge_cx = grid["cx"][ridge_mask]
    ridge_cy = grid["cy"][ridge_mask]
    ridge_elev = grid["elevation"][ridge_mask]
    ridge_flow = flow_acc[ridge_mask]

    # Sort descending by flow so the heaviest channels appear first
    sort_order = np.argsort(-ridge_flow)[:400]
    ridge_points = []
    for i in sort_order:
        x_km = round(float((ridge_cx[i] - minx) / 1000.0), 2)
        y_km = round(float((ridge_cy[i] - miny) / 1000.0), 2)
        e = float(ridge_elev[i])
        ridge_points.append([x_km, y_km, round(e, 1)])

    elev_valid = elev_masked[np.isfinite(elev_masked)]

    result = {
        "size": size,
        "x_km": [round(float((x - minx) / 1000.0), 2) for x in xs],
        "y_km": [round(float((y - miny) / 1000.0), 2) for y in ys],
        "elevation": z_grid,
        "probability": _map_field(state["probability"]),
        "flood": _map_field(state["flood_prob"]),
        "landslide": _map_field(state["landslide_prob"]),
        "composite": _map_field(state["composite_risk"]),
        "slope_norm": _map_field(slope_scaled),
        "flow_norm": _map_field(flow_scaled),
        "curvature": _map_field(curv_scaled),
        "ridge_points": ridge_points,
        "elev_min": float(np.nanmin(elev_valid)) if len(elev_valid) > 0 else 0.0,
        "elev_max": float(np.nanmax(elev_valid)) if len(elev_valid) > 0 else 1000.0,
    }
    if scenario_delta_field is not None:
        result["scenario_delta"] = scenario_delta_field
    return result


def _area_km2_stats(grid: dict, prob: np.ndarray, sat: np.ndarray) -> dict:
    cell_areas = (grid["res_m"] / 1000.0) ** 2
    high_mask = prob >= 0.50
    ext_mask = prob >= 0.75
    return {
        "totalAreaKm2": round(float(np.sum(cell_areas)), 1),
        "highRiskAreaKm2": round(float(np.sum(cell_areas[high_mask])), 1),
        "extremeRiskAreaKm2": round(float(np.sum(cell_areas[ext_mask])), 1),
        "meanSaturation": round(float(np.mean(sat)), 2),
    }


def _extract_flow_corridors(grid: dict, graph: dict, state: dict, max_edges: int = 280) -> list[dict]:
    """Extract top hydrological flow edges for interactive 'How Water Flows' visualization."""
    src = graph["src"]
    dst = graph["dst"]
    if len(src) == 0:
        return []
    # Score edges by upstream flood/accumulation + elevation drop
    score = state["flood_index"][src] * np.maximum(grid["elevation"][src] - grid["elevation"][dst], 1.0)
    k = min(max_edges, len(score))
    top_idx = np.argpartition(score, -k)[-k:]
    lon = grid["lon"]
    lat = grid["lat"]
    elev = grid["elevation"]
    return [
        {
            "from_id": int(src[i]),
            "to_id": int(dst[i]),
            "lat1": round(float(lat[src[i]]), 4),
            "lon1": round(float(lon[src[i]]), 4),
            "lat2": round(float(lat[dst[i]]), 4),
            "lon2": round(float(lon[dst[i]]), 4),
            "drop_m": round(float(elev[src[i]] - elev[dst[i]]), 1),
            "flow": round(float(state["flood_index"][src[i]]), 2),
        }
        for i in top_idx
    ]


def _run_scenario_variant(
    base_grid: dict,
    base_graph: dict,
    base_state: dict,
    terrain_bundle: dict,
    rain_factor: float,
    refine_threshold: float,
    max_depth: int = 2,
) -> tuple[dict, dict]:
    """
    Simulate an individual rainfall scenario (Normal / Heavy / Extreme) and
    perform scenario-specific dynamic adaptive refinement (Claim 9 & [0126]-[0127]).
    """
    t0 = time.perf_counter()
    scaled_rain = base_state["last_rain"] * float(rain_factor)
    mem_s = update_memory(base_state["memory"] * float(rain_factor) * 0.7, scaled_rain, decay=0.72)

    flood_s = compute_flood_index(
        mem_s,
        base_grid["slope"],
        base_grid["flow_acc"],
        base_graph,
        base_state["flood_index"] * float(rain_factor) * 0.7,
    )
    sat_s = compute_saturation(mem_s, flood_s)
    stress_s = compute_landslide_stress(
        sat_s, base_grid["slope"], base_grid["curvature"], base_grid["resistance"]
    )
    probs_s = compute_composite_and_probabilities(
        flood_s,
        stress_s,
        mem_s,
        base_grid["slope"],
        scaled_rain,
        sat_s,
        theta=base_state["theta"],
    )

    scen_state = {
        "memory": mem_s,
        "flood_index": flood_s,
        "saturation": sat_s,
        "resistance": base_grid["resistance"],
        "landslide_stress": stress_s,
        "last_rain": scaled_rain,
        "theta": base_state["theta"],
        **probs_s,
    }

    scen_grid, scen_state, _, refine_info = adaptive_refine_and_reevaluate(
        base_grid,
        scen_state,
        terrain_bundle,
        threshold=refine_threshold,
        max_depth=max_depth,
        max_cells_per_pass=350,
    )

    area_stats = _area_km2_stats(scen_grid, scen_state["probability"], scen_state["saturation"])
    elapsed_ms = round((time.perf_counter() - t0) * 1000, 1)

    tree = cKDTree(np.column_stack((scen_grid["cx"], scen_grid["cy"])))
    return scen_state, {
        "tree": tree,
        "scen_grid": scen_grid,
        "refine_info": refine_info,
        "mean_prob": float(np.mean(scen_state["probability"])),
        "p95_prob": float(np.percentile(scen_state["probability"], 95)),
        "max_prob": float(np.max(scen_state["probability"])),
        "mean_flood": float(np.mean(scen_state["flood_prob"])),
        "mean_landslide": float(np.mean(scen_state["landslide_prob"])),
        "total_cells": int(len(scen_grid["cell_id"])),
        "risk_counts": categorize_risk(scen_state["probability"]),
        "compute_ms": elapsed_ms,
        **area_stats,
    }


def build_compact_geojson(
    grid: dict,
    state: dict,
    scenario_probs: dict,
    crs_str: str,
) -> dict:
    """
    Vectorized UTM -> WGS84 bounding-box transform and fast compact GeoJSON assembly.
    Serializes 100% of base + adaptively refined sub-cells in ~50 ms.
    """
    n = len(grid["cell_id"])
    transformer = Transformer.from_crs(crs_str, "EPSG:4326", always_xy=True)

    # Transform all 4 corners vectorized in one shot
    lon_min, lat_min = transformer.transform(grid["minx"], grid["miny"])
    lon_max, lat_max = transformer.transform(grid["maxx"], grid["maxy"])

    lon_min = np.round(lon_min, 4)
    lat_min = np.round(lat_min, 4)
    lon_max = np.round(lon_max, 4)
    lat_max = np.round(lat_max, 4)

    prob = state["probability"]
    phys_p = state.get("physics_probability", prob)
    ml_p = state.get("ml_score")
    hybrid_w = state.get("hybrid_weight", "100% Physics")
    flood_p = state["flood_prob"]
    land_p = state["landslide_prob"]
    comp = state["composite_risk"]
    h_idx = state["hazard_index"]
    elev = grid["elevation"]
    slope = grid["slope"]
    resis = grid["resistance"]
    mem = state["memory"]
    sat = state["saturation"]
    levels = grid["level"]
    res_m = grid["res_m"]
    cids = grid["cell_id"]

    norm_p = scenario_probs["normal"]
    heavy_p = scenario_probs["heavy"]
    ext_p = scenario_probs["extreme"]

    features = []
    for i in range(n):
        p_val = float(prob[i])
        if p_val < 0.25:
            r_lvl = "low"
        elif p_val < 0.50:
            r_lvl = "medium"
        elif p_val < 0.75:
            r_lvl = "high"
        else:
            r_lvl = "extreme"

        x0 = float(lon_min[i])
        y0 = float(lat_min[i])
        x1 = float(lon_max[i])
        y1 = float(lat_max[i])

        features.append({
            "type": "Feature",
            "id": int(cids[i]),
            "geometry": {
                "type": "Polygon",
                "coordinates": [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]],
            },
            "properties": {
                "cell_id": int(cids[i]),
                "level": int(levels[i]),
                "res_m": int(res_m[i]),
                "elev": round(float(elev[i]), 1),
                "slope": round(float(slope[i]), 2),
                "resistance": round(float(resis[i]), 3),
                "memory": round(float(mem[i]), 2),
                "saturation": round(float(sat[i]), 2),
                "flood": round(float(flood_p[i]), 4),
                "landslide": round(float(land_p[i]), 4),
                "risk": round(float(comp[i]), 4),
                "physics_score": round(float(phys_p[i]), 4),
                "ml_score": round(float(ml_p[i]), 4) if ml_p is not None else None,
                "hybrid_weight": hybrid_w,
                "hybrid_risk_score": round(p_val, 4),
                "probability": round(p_val, 4),
                "hazard_index": round(float(h_idx[i]), 4),
                "normal_prob": round(float(norm_p[i]), 4),
                "heavy_prob": round(float(heavy_p[i]), 4),
                "extreme_prob": round(float(ext_p[i]), 4),
                "diff_heavy": round(float(heavy_p[i] - norm_p[i]), 4),
                "diff_extreme": round(float(ext_p[i] - norm_p[i]), 4),
                "risk_level": r_lvl,
            },
        })

    return {"type": "FeatureCollection", "features": features}


def generate_fast_plots(
    region: str,
    mode: str,
    terrain_bundle: dict,
    grid: dict,
    state: dict,
    scenario_probs: dict,
    out_dir: Path,
) -> list[str]:
    """Generate publication-grade matplotlib outputs in < 0.8 seconds."""
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt

    # Fast grid rasterization onto a 220x220 preview grid
    h, w = 220, 220
    minx, miny, maxx, maxy = terrain_bundle["bounds"]
    xs = np.linspace(minx, maxx, w)
    ys = np.linspace(maxy, miny, h)
    gx, gy = np.meshgrid(xs, ys)

    tree = cKDTree(np.column_stack((grid["cx"], grid["cy"])))
    dists, idx = tree.query(np.column_stack((gx.ravel(), gy.ravel())))
    valid = dists <= float(np.max(grid["res_m"])) * 1.4

    def _to_img(arr):
        vals = np.where(valid, arr[idx], np.nan)
        return vals.reshape(h, w)

    prob_img = _to_img(state["probability"])
    flood_img = _to_img(state["flood_prob"])
    land_img = _to_img(state["landslide_prob"])
    comp_img = _to_img(state["composite_risk"])

    norm_img = _to_img(scenario_probs["normal"])
    heavy_img = _to_img(scenario_probs["heavy"])
    ext_img = _to_img(scenario_probs["extreme"])

    plt.style.use("dark_background")

    # 1. Probability Map + Histogram
    fig, axes = plt.subplots(1, 2, figsize=(13, 5), dpi=110)
    im = axes[0].imshow(prob_img, cmap="YlOrRd", vmin=0.0, vmax=1.0)
    axes[0].set_title("Hazard Probability Map (Refined Graph)")
    axes[0].axis("off")
    plt.colorbar(im, ax=axes[0], fraction=0.046)
    axes[1].hist(state["probability"], bins=30, range=(0, 1), color="#ef4444", alpha=0.85, edgecolor="#1e293b")
    axes[1].set_title("Hazard Probability Distribution")
    axes[1].set_xlabel("Hazard Probability")
    axes[1].set_ylabel("Spatial Units")
    plt.tight_layout()
    p1 = out_dir / f"{region}_{mode}_prob_hist.png"
    plt.savefig(p1, dpi=110)
    plt.close(fig)

    # 2. Multi-Hazard 2x2
    fig, axes = plt.subplots(2, 2, figsize=(13, 10), dpi=110)
    panels = [
        (axes[0, 0], flood_img, "Blues", "Flood Risk Map (602)"),
        (axes[0, 1], land_img, "Oranges", "Landslide Risk Map (604)"),
        (axes[1, 0], comp_img, "RdPu", "Composite Hazard Map (606)"),
        (axes[1, 1], prob_img, "YlOrRd", "Hazard Probability Map (608)"),
    ]
    for ax, img, cmap, title in panels:
        im_p = ax.imshow(img, cmap=cmap, vmin=0.0, vmax=1.0)
        ax.set_title(title)
        ax.axis("off")
        plt.colorbar(im_p, ax=ax, fraction=0.046)
    plt.tight_layout()
    p2 = out_dir / f"{region}_{mode}_multi_hazard.png"
    plt.savefig(p2, dpi=110)
    plt.close(fig)

    # 3. Rainfall Scenario Comparison
    fig, axes = plt.subplots(1, 3, figsize=(15, 5), dpi=110)
    for ax, img, title in [
        (axes[0], norm_img, "Normal Rainfall Scenario (702)"),
        (axes[1], heavy_img, "Heavy Rainfall Scenario (704)"),
        (axes[2], ext_img, "Extreme Rainfall Scenario (706)"),
    ]:
        im_s = ax.imshow(img, cmap="magma", vmin=0.0, vmax=1.0)
        ax.set_title(title)
        ax.axis("off")
        plt.colorbar(im_s, ax=ax, fraction=0.046)
    plt.tight_layout()
    p3 = out_dir / f"{region}_{mode}_rainfall_scenario.png"
    plt.savefig(p3, dpi=110)
    plt.close(fig)

    return [
        f"/outputs/{p1.name}",
        f"/outputs/{p2.name}",
        f"/outputs/{p3.name}",
    ]


def run_digital_twin(
    region: str = "uttarakhand",
    mode: str = "historical",
    rain_input: float = 100.0,
    duration_days: int = 7,
    initial_saturation: float = 0.15,
    refine_threshold: float = 0.48,
    max_depth: int = 2,
    skip_plots: bool = True,
    base_dir: str | Path = BASE_DIR,
    start_date: str | None = None,
    end_date: str | None = None,
    force_refresh: bool = False,
) -> dict:
    """
    Execute the complete end-to-end Digital Twin pipeline in seconds.
    Returns full GeoJSON, telemetry, 3D real-DEM surface, scenarios, and timings.
    """
    base_path = Path(base_dir)
    out_dir = base_path / "outputs"
    out_dir.mkdir(parents=True, exist_ok=True)
    t_start = time.perf_counter()
    timings = {}

    if region not in REGION_CONFIG:
        raise ValueError(f"Unsupported region: {region}")
    cfg = REGION_CONFIG[region]

    # 1. Terrain Data Processing Module (100)
    write_progress(10, "Acquiring & processing DEM terrain data...", base_path)
    t0 = time.perf_counter()
    terrain_bundle = load_region_terrain_bundle(region, str(base_path))
    timings["terrain_ms"] = round((time.perf_counter() - t0) * 1000, 1)

    # 2. Grid Generation Module (102)
    write_progress(22, "Partitioning terrain into adaptive spatial units...", base_path)
    t0 = time.perf_counter()
    base_grid = generate_base_grid(terrain_bundle)
    n_base = len(base_grid["cell_id"])
    timings["grid_ms"] = round((time.perf_counter() - t0) * 1000, 1)

    # 3. Terrain Graph Construction Module (104)
    write_progress(35, "Constructing directed hydrological terrain graph G=(V,E)...", base_path)
    t0 = time.perf_counter()
    base_graph = build_downhill_graph(base_grid)
    timings["graph_ms"] = round((time.perf_counter() - t0) * 1000, 1)

    # 4. Data Acquisition Layer (106)
    write_progress(46, f"Acquiring {mode} rainfall & environmental streams...", base_path)
    t0 = time.perf_counter()
    rainfall_meta = {"mode": mode}
    if mode == "historical":
        precip_3d, r_lat, r_lon, date_labels = load_chirps_subset(
            region,
            cfg["rainfall"],
            cfg["strict_bbox"],
            str(base_path),
            start_date=start_date,
            end_date=end_date,
        )
        rain_steps = map_rainfall_series_to_grid(
            precip_3d, r_lat, r_lon, base_grid["lon"], base_grid["lat"]
        )
        rainfall_meta.update({
            "provider": "CHIRPS v2.0",
            "source": "CHIRPS v2.0 (Aug 2018 Archive)",
            "data_type": "Satellite-gauge historical rainfall archive",
            "freshness": "historical",
            "start_date": date_labels[0] if date_labels else "2018-08-01",
            "end_date": date_labels[-1] if date_labels else "2018-08-30",
            "steps": int(rain_steps.shape[0]),
            "mean_total_mm": round(float(np.mean(np.sum(rain_steps, axis=0))), 2),
            "max_total_mm": round(float(np.max(np.sum(rain_steps, axis=0))), 2),
        })
    elif mode == "live":
        rain_steps, live_soil, live_meta = fetch_live_rainfall_grid(
            region,
            cfg["strict_bbox"],
            base_grid["lon"],
            base_grid["lat"],
            force_refresh=force_refresh,
        )
        rainfall_meta.update(live_meta)
        effective_init_sat = float(np.mean(live_soil))
    else:
        steps = max(1, min(30, int(duration_days)))
        daily_mm = max(0.0, min(500.0, float(rain_input)))
        # Realistic slight orographic boost on steep slopes in dynamic mode
        orographic = 1.0 + 0.15 * np.clip(base_grid["slope"] / 40.0, 0.0, 1.0)
        rain_steps = np.tile((daily_mm * orographic).astype(np.float32), (steps, 1))
        rainfall_meta.update({
            "provider": "User Scenario",
            "source": "Hypothetical What-If Input",
            "data_type": "User-defined hypothetical scenario",
            "freshness": "scenario",
            "steps": steps,
            "daily_input_mm": daily_mm,
            "mean_total_mm": round(float(daily_mm * steps), 2),
            "max_total_mm": round(float(np.max(np.sum(rain_steps, axis=0))), 2),
        })
        effective_init_sat = initial_saturation
    timings["rainfall_ms"] = round((time.perf_counter() - t0) * 1000, 1)

    if mode == "historical":
        effective_init_sat = 0.05

    # 5. Rainfall Memory (108) + Hazard Computation Engine (110)
    write_progress(60, "Propagating rainfall memory & hydrological graph flow...", base_path)
    t0 = time.perf_counter()
    persisted_restored = False
    prior_live = None
    if mode == "live":
        prior_live = load_live_state(region, base_path, n_base)

    base_state, timeline = run_temporal_simulation(
        base_grid,
        base_graph,
        rain_steps,
        initial_saturation=effective_init_sat,
        decay=0.72,
        record_timeline=True,
    )

    if mode == "live":
        cur_ts = str(rainfall_meta.get("data_timestamp") or "")
        if prior_live is not None:
            persisted_restored = True
            prior_ts = str(prior_live["meta"].get("last_data_timestamp") or "")
            if cur_ts == prior_ts:
                base_state["memory"] = prior_live["memory"].copy()
                base_state["flood_index"] = prior_live["flood_index"].copy()
                base_state["saturation"] = prior_live["saturation"].copy()
            else:
                base_state["memory"] = np.maximum(
                    base_state["memory"],
                    0.72 * prior_live["memory"] + rain_steps[-1],
                ).astype(np.float32)
                base_state["flood_index"] = compute_flood_index(
                    base_state["memory"],
                    base_grid["slope"],
                    base_grid["flow_acc"],
                    base_graph,
                    prior_live["flood_index"],
                )
                base_state["saturation"] = compute_saturation(
                    base_state["memory"], base_state["flood_index"]
                )
            base_state["landslide_stress"] = compute_landslide_stress(
                base_state["saturation"],
                base_grid["slope"],
                base_grid["curvature"],
                base_grid["resistance"],
            )
            base_state.update(compute_composite_and_probabilities(
                base_state["flood_index"],
                base_state["landslide_stress"],
                base_state["memory"],
                base_grid["slope"],
                rain_steps[-1],
                base_state["saturation"],
                theta=base_state["theta"],
            ))
        if prior_live is None or cur_ts != prior_live["meta"].get("last_data_timestamp"):
            save_live_state(region, base_path, base_state, cur_ts)
    timings["simulation_ms"] = round((time.perf_counter() - t0) * 1000, 1)

    # 6. Adaptive Grid Refinement Module (112) + Claim 8 Re-evaluation
    write_progress(75, "Refining high-risk spatial units & rebuilding G_refined...", base_path)
    t0 = time.perf_counter()
    refined_grid, refined_state, refined_graph, refine_info = adaptive_refine_and_reevaluate(
        base_grid,
        base_state,
        terrain_bundle,
        threshold=refine_threshold,
        max_depth=max_depth,
        max_cells_per_pass=450,
    )
    timings["refinement_ms"] = round((time.perf_counter() - t0) * 1000, 1)

    # 7. Scenario Simulation Environment (700) & Claim 9 (per-scenario refinement)
    write_progress(86, "Simulating Normal, Heavy & Extreme scenarios with dynamic refinement...", base_path)
    t0 = time.perf_counter()
    scenario_base_state = dict(base_state)
    # In dynamic or dry live mode, calibrate scenarios around meteorological bands (35 / 77 / 133 mm)
    if mode == "dynamic" or float(np.mean(base_state["last_rain"])) < 5.0:
        base_mm = np.full(n_base, 35.0, dtype=np.float32)
        scenario_base_state["last_rain"] = base_mm
        scenario_base_state["memory"] = base_mm * 2.2
        scenario_base_state["flood_index"] = compute_flood_index(
            scenario_base_state["memory"],
            base_grid["slope"],
            base_grid["flow_acc"],
            base_graph,
            np.zeros(n_base, dtype=np.float32),
        )
        n_factor, h_factor, e_factor = 1.0, 2.2, 3.8
    else:
        n_factor, h_factor, e_factor = 0.75, 1.5, 2.5

    scen_n_state, scen_n_meta = _run_scenario_variant(
        base_grid, base_graph, scenario_base_state, terrain_bundle,
        rain_factor=n_factor, refine_threshold=max(0.55, refine_threshold + 0.05), max_depth=max_depth
    )
    scen_h_state, scen_h_meta = _run_scenario_variant(
        base_grid, base_graph, scenario_base_state, terrain_bundle,
        rain_factor=h_factor, refine_threshold=refine_threshold, max_depth=max_depth
    )
    scen_e_state, scen_e_meta = _run_scenario_variant(
        base_grid, base_graph, scenario_base_state, terrain_bundle,
        rain_factor=e_factor, refine_threshold=max(0.35, refine_threshold - 0.08), max_depth=max_depth
    )

    # Map scenario probabilities onto the primary refined_grid centroids
    ref_pts = np.column_stack((refined_grid["cx"], refined_grid["cy"]))
    _, idx_n = scen_n_meta["tree"].query(ref_pts)
    _, idx_h = scen_h_meta["tree"].query(ref_pts)
    _, idx_e = scen_e_meta["tree"].query(ref_pts)

    scenario_probs = {
        "normal": scen_n_state["probability"][idx_n],
        "heavy": scen_h_state["probability"][idx_h],
        "extreme": scen_e_state["probability"][idx_e],
    }
    timings["scenario_ms"] = round((time.perf_counter() - t0) * 1000, 1)

    # 8. ML Hybrid Blending (when XGBoost runtime is available and moisture > 0)
    write_progress(92, "Computing calibrated hybrid ML + Physics scores...", base_path)
    t0 = time.perf_counter()
    refined_state["physics_probability"] = refined_state["probability"].copy()
    ml_scores = predict_ml_batch(
        refined_state["flood_prob"],
        refined_state["landslide_prob"],
        refined_state["composite_risk"],
        refined_state["memory"] * 12.0,
        refined_state["memory"] * 8.0,
    )
    ml_active = ml_scores is not None
    if ml_active:
        # Gate ML by moisture so dry 0mm baseline remains 0.0
        moisture_gate = (1.0 - np.exp(-np.maximum(refined_state["memory"], 0.0) / 24.0)).astype(np.float32)
        gated_ml = (ml_scores * moisture_gate).astype(np.float32)
        refined_state["ml_score"] = gated_ml
        refined_state["hybrid_weight"] = "70% Physics / 30% XGBoost"
        refined_state["probability"] = np.clip(
            0.70 * refined_state["physics_probability"] + 0.30 * gated_ml,
            0.0,
            1.0,
        ).astype(np.float32)
    else:
        refined_state["ml_score"] = None
        refined_state["hybrid_weight"] = "100% Physics"

    # 9. Predictive Output Generation & Serialization
    write_progress(95, "Building GeoJSON, 3D DEM surface & distributions...", base_path)
    geojson_data = build_compact_geojson(
        refined_grid, refined_state, scenario_probs, terrain_bundle["crs"]
    )

    geojson_path = out_dir / f"{region}_{mode}.geojson"
    with open(geojson_path, "w", encoding="utf-8") as f:
        json.dump(geojson_data, f, separators=(",", ":"))

    _scenario_states_for_3d = {
        "normal_prob": scenario_probs.get("normal", refined_state["probability"]),
        "heavy_prob": scenario_probs.get("heavy", refined_state["probability"]),
    }
    surface_3d = build_3d_terrain_surface(
        terrain_bundle, refined_grid, refined_state,
        size=80, scenario_states=_scenario_states_for_3d,
    )
    distribution = compute_distribution(refined_state["probability"], bins=20)

    prob_arr = refined_state["probability"]
    flood_stats = categorize_risk(refined_state["flood_prob"])
    land_stats = categorize_risk(refined_state["landslide_prob"])
    prob_stats = categorize_risk(prob_arr)

    plots = None
    if not skip_plots:
        plots = generate_fast_plots(
            region, mode, terrain_bundle, refined_grid, refined_state, scenario_probs, out_dir
        )

    timings["serialize_ms"] = round((time.perf_counter() - t0) * 1000, 1)
    total_ms = round((time.perf_counter() - t_start) * 1000, 1)
    timings["total_ms"] = total_ms

    sim_id = str(uuid.uuid4())[:12]
    sim_timestamp = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
    primary_area = _area_km2_stats(refined_grid, prob_arr, refined_state["saturation"])
    flow_corridors = _extract_flow_corridors(refined_grid, refined_graph, refined_state)

    stats_payload = {
        "simId": sim_id,
        "simTimestamp": sim_timestamp,
        "terrainVersion": "SRTM-30m-UTM-v2",
        "modelVersion": "AdaptiveTerrainGraph-Hybrid-2.0" if ml_active else "AdaptiveTerrainGraph-Physics-2.0",
        "operatingMode": "Hybrid Physics + XGBoost (CalibratedClassifierCV)" if ml_active else "Physics-Based Adaptive Terrain Graph",
        "persistedStateRestored": persisted_restored,
        "mlActive": ml_active,
        "mlMeanScore": round(float(np.mean(ml_scores)), 4) if ml_active else None,
        "region": region,
        "regionName": cfg["name"],
        "mode": mode,
        "baseResM": float(cfg["base_res_m"]),
        "refineThreshold": float(refine_threshold),
        "executionMs": total_ms,
        "timings": timings,
        "rainfall": rainfall_meta,
        "area": primary_area,
        "grid": {
            "baseCells": int(n_base),
            "refinedCells": int(len(refined_grid["cell_id"])),
            "graphNodes": int(refined_graph["node_count"]),
            "graphEdges": int(refined_graph["edge_count"]),
            "meanOutDegree": round(float(refined_graph["mean_out_degree"]), 2),
            "refinement": refine_info,
        },
        "probRange": {"min": round(float(np.min(prob_arr)), 4), "max": round(float(np.max(prob_arr)), 4)},
        "floodRange": {
            "min": round(float(np.min(refined_state["flood_prob"])), 4),
            "max": round(float(np.max(refined_state["flood_prob"])), 4),
        },
        "stressRange": {
            "min": round(float(np.min(refined_state["landslide_prob"])), 4),
            "max": round(float(np.max(refined_state["landslide_prob"])), 4),
        },
        "riskRange": {
            "min": round(float(np.min(refined_state["composite_risk"])), 4),
            "max": round(float(np.max(refined_state["composite_risk"])), 4),
        },
        "floodRisk": flood_stats,
        "landslideRisk": land_stats,
        "overallProbability": prob_stats,
        "earlyWarning": {
            "triggered": bool(prob_stats["extreme"] > 0 or float(np.max(prob_arr)) >= 0.75),
            "extremeCells": int(prob_stats["extreme"]),
            "highPlusExtremeCells": int(prob_stats["high"] + prob_stats["extreme"]),
            "peakProbability": round(float(np.max(prob_arr)), 4),
        },
        "scenarios": {
            "normal": {
                "meanProb": round(scen_n_meta["mean_prob"], 4),
                "p95Prob": round(scen_n_meta["p95_prob"], 4),
                "maxProb": round(scen_n_meta["max_prob"], 4),
                "meanFlood": round(scen_n_meta["mean_flood"], 4),
                "meanLandslide": round(scen_n_meta["mean_landslide"], 4),
                "totalCells": scen_n_meta["total_cells"],
                "levels": scen_n_meta["refine_info"]["level_breakdown"],
                "riskCounts": scen_n_meta["risk_counts"],
                "highRiskAreaKm2": scen_n_meta["highRiskAreaKm2"],
                "meanSaturation": scen_n_meta["meanSaturation"],
                "computeMs": scen_n_meta["compute_ms"],
            },
            "heavy": {
                "meanProb": round(scen_h_meta["mean_prob"], 4),
                "p95Prob": round(scen_h_meta["p95_prob"], 4),
                "maxProb": round(scen_h_meta["max_prob"], 4),
                "meanFlood": round(scen_h_meta["mean_flood"], 4),
                "meanLandslide": round(scen_h_meta["mean_landslide"], 4),
                "totalCells": scen_h_meta["total_cells"],
                "levels": scen_h_meta["refine_info"]["level_breakdown"],
                "riskCounts": scen_h_meta["risk_counts"],
                "highRiskAreaKm2": scen_h_meta["highRiskAreaKm2"],
                "meanSaturation": scen_h_meta["meanSaturation"],
                "computeMs": scen_h_meta["compute_ms"],
            },
            "extreme": {
                "meanProb": round(scen_e_meta["mean_prob"], 4),
                "p95Prob": round(scen_e_meta["p95_prob"], 4),
                "maxProb": round(scen_e_meta["max_prob"], 4),
                "meanFlood": round(scen_e_meta["mean_flood"], 4),
                "meanLandslide": round(scen_e_meta["mean_landslide"], 4),
                "totalCells": scen_e_meta["total_cells"],
                "levels": scen_e_meta["refine_info"]["level_breakdown"],
                "riskCounts": scen_e_meta["risk_counts"],
                "highRiskAreaKm2": scen_e_meta["highRiskAreaKm2"],
                "meanSaturation": scen_e_meta["meanSaturation"],
                "computeMs": scen_e_meta["compute_ms"],
            },
        },
        "distribution": distribution,
        "timeline": timeline,
        "theta": round(float(refined_state["theta"]), 4),
    }

    bundle_path = out_dir / f"{region}_{mode}_bundle.json"
    with open(bundle_path, "w", encoding="utf-8") as f:
        json.dump(
            {
                "stats": stats_payload,
                "surface3d": surface_3d,
                "flowCorridors": flow_corridors,
                "plots": plots,
            },
            f,
            separators=(",", ":"),
        )

    write_progress(100, f"Completed in {total_ms / 1000.0:.2f}s", base_path)

    return {
        "status": "success",
        "message": f"Digital Twin completed for {cfg['name']} ({mode}) in {total_ms / 1000.0:.2f}s",
        "geojsonUrl": f"/outputs/{geojson_path.name}",
        "inline_geojson": geojson_data,
        "stats": stats_payload,
        "surface3d": surface_3d,
        "flowCorridors": flow_corridors,
        "plots": plots,
        "_runtime": {
            "grid": refined_grid,
            "graph": refined_graph,
            "state": refined_state,
        },
    }


def main():
    parser = argparse.ArgumentParser(description="Adaptive Terrain Graph Multi-Hazard Digital Twin")
    parser.add_argument("--region", type=str, default="uttarakhand", choices=list(REGION_CONFIG.keys()))
    parser.add_argument("--mode", type=str, default="historical", choices=["historical", "live", "dynamic"])
    parser.add_argument("--rain_input", type=float, default=100.0)
    parser.add_argument("--duration_days", type=int, default=7)
    parser.add_argument("--initial_saturation", type=float, default=0.15)
    parser.add_argument("--skip_plots", type=int, default=0)
    args = parser.parse_args()

    res = run_digital_twin(
        region=args.region,
        mode=args.mode,
        rain_input=args.rain_input,
        duration_days=args.duration_days,
        initial_saturation=args.initial_saturation,
        skip_plots=bool(args.skip_plots),
    )
    st = res["stats"]
    print(f"\n=== {st['regionName']} ({st['mode'].upper()}) ===")
    print(f"Total Runtime: {st['executionMs'] / 1000.0:.2f}s | Timings (ms): {st['timings']}")
    print(f"Grid: {st['grid']['baseCells']} base -> {st['grid']['refinedCells']} refined | Levels: {st['grid']['refinement']['level_breakdown']}")
    print(f"Graph: {st['grid']['graphNodes']} nodes, {st['grid']['graphEdges']} directed edges (deg={st['grid']['meanOutDegree']})")
    print(f"Probability Range: {st['probRange']} | Overall Risk: {st['overallProbability']}")
    print(f"Scenarios: Normal mean={st['scenarios']['normal']['meanProb']}, Heavy={st['scenarios']['heavy']['meanProb']}, Extreme={st['scenarios']['extreme']['meanProb']}")


if __name__ == "__main__":
    main()
