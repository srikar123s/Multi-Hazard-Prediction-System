import numpy as np
from pyproj import Transformer

from core.terrain import sample_terrain_attributes
from core.graph import build_downhill_graph
from services.hazard_service import (
    compute_flood_index,
    compute_saturation,
    compute_landslide_stress,
    compute_composite_and_probabilities,
)


def subdivide_high_risk_cells(
    grid: dict,
    state: dict,
    terrain_bundle: dict,
    threshold: float = 0.50,
    max_depth: int = 2,
    max_cells_to_split: int = 450,
) -> tuple[dict, dict, int]:
    """
    Adaptive Grid Refinement Module (112) & Claim 8:
    Identifies spatial units whose hazard probability exceeds threshold T_h,
    performs quadtree subdivision into 4 finer-resolution sub-units,
    inherits parent state attributes, re-samples finer DEM terrain attributes,
    and rebuilds the multi-resolution grid & state.
    """
    prob = state["probability"]
    level = grid["level"]

    candidates = np.where((prob >= threshold) & (level < max_depth))[0]
    if len(candidates) == 0:
        return grid, state, 0

    if len(candidates) > max_cells_to_split:
        order = np.argsort(prob[candidates])[::-1][:max_cells_to_split]
        candidates = np.sort(candidates[order])

    split_mask = np.zeros(len(prob), dtype=bool)
    split_mask[candidates] = True
    keep_mask = ~split_mask

    # Parent indices to split
    p_idx = candidates
    dx = (grid["maxx"][p_idx] - grid["minx"][p_idx]) * 0.5
    dy = (grid["maxy"][p_idx] - grid["miny"][p_idx]) * 0.5

    # Vectorized 4-quadrant generation per parent cell (0,0), (1,0), (0,1), (1,1)
    offsets_x = np.array([0.0, 1.0, 0.0, 1.0], dtype=np.float64)
    offsets_y = np.array([0.0, 0.0, 1.0, 1.0], dtype=np.float64)

    c_minx = (grid["minx"][p_idx, None] + dx[:, None] * offsets_x[None, :]).ravel()
    c_miny = (grid["miny"][p_idx, None] + dy[:, None] * offsets_y[None, :]).ravel()
    c_maxx = c_minx + np.repeat(dx, 4)
    c_maxy = c_miny + np.repeat(dy, 4)
    c_cx = 0.5 * (c_minx + c_maxx)
    c_cy = 0.5 * (c_miny + c_maxy)

    c_level = np.repeat(grid["level"][p_idx] + 1, 4).astype(np.int8)
    c_res = np.repeat(grid["res_m"][p_idx] * 0.5, 4).astype(np.float32)
    c_parent = np.repeat(grid["cell_id"][p_idx], 4).astype(np.int32)

    transformer = Transformer.from_crs(terrain_bundle["crs"], "EPSG:4326", always_xy=True)
    c_lon, c_lat = transformer.transform(c_cx, c_cy)

    # Re-sample finer DEM attributes at child centroids (Claim 8)
    c_attrs = sample_terrain_attributes(terrain_bundle, c_cx, c_cy)
    # Fallback to parent elevation/slope if child lands on a boundary pixel NaN
    p_elev_rep = np.repeat(grid["elevation"][p_idx], 4)
    p_slope_rep = np.repeat(grid["slope"][p_idx], 4)
    c_elev = np.where(np.isfinite(c_attrs["elevation"]), c_attrs["elevation"], p_elev_rep).astype(np.float32)
    c_slope = np.where(np.isfinite(c_attrs["slope"]), c_attrs["slope"], p_slope_rep).astype(np.float32)

    refined_grid = {
        "parent_id": np.concatenate([grid["parent_id"][keep_mask], c_parent]),
        "level": np.concatenate([grid["level"][keep_mask], c_level]),
        "res_m": np.concatenate([grid["res_m"][keep_mask], c_res]),
        "minx": np.concatenate([grid["minx"][keep_mask], c_minx]),
        "miny": np.concatenate([grid["miny"][keep_mask], c_miny]),
        "maxx": np.concatenate([grid["maxx"][keep_mask], c_maxx]),
        "maxy": np.concatenate([grid["maxy"][keep_mask], c_maxy]),
        "cx": np.concatenate([grid["cx"][keep_mask], c_cx]),
        "cy": np.concatenate([grid["cy"][keep_mask], c_cy]),
        "lon": np.concatenate([grid["lon"][keep_mask], c_lon.astype(np.float32)]),
        "lat": np.concatenate([grid["lat"][keep_mask], c_lat.astype(np.float32)]),
        "elevation": np.concatenate([grid["elevation"][keep_mask], c_elev]),
        "slope": np.concatenate([grid["slope"][keep_mask], c_slope]),
        "curvature": np.concatenate([grid["curvature"][keep_mask], c_attrs["curvature"]]),
        "flow_acc": np.concatenate([grid["flow_acc"][keep_mask], c_attrs["flow_acc"]]),
        "resistance": np.concatenate([grid["resistance"][keep_mask], c_attrs["resistance"]]),
        "crs": grid["crs"],
    }
    n_new = len(refined_grid["level"])
    refined_grid["cell_id"] = np.arange(n_new, dtype=np.int32)

    # Inherit hydrological memory & intensity state (intensive properties preserved per unit area)
    refined_state = {
        "memory": np.concatenate([state["memory"][keep_mask], np.repeat(state["memory"][p_idx], 4)]),
        "flood_index": np.concatenate([state["flood_index"][keep_mask], np.repeat(state["flood_index"][p_idx], 4)]),
        "saturation": np.concatenate([state["saturation"][keep_mask], np.repeat(state["saturation"][p_idx], 4)]),
        "resistance": refined_grid["resistance"],
        "landslide_stress": np.concatenate([state["landslide_stress"][keep_mask], np.repeat(state["landslide_stress"][p_idx], 4)]),
        "hazard_index": np.concatenate([state["hazard_index"][keep_mask], np.repeat(state["hazard_index"][p_idx], 4)]),
        "composite_risk": np.concatenate([state["composite_risk"][keep_mask], np.repeat(state["composite_risk"][p_idx], 4)]),
        "probability": np.concatenate([state["probability"][keep_mask], np.repeat(state["probability"][p_idx], 4)]),
        "last_rain": np.concatenate([state["last_rain"][keep_mask], np.repeat(state["last_rain"][p_idx], 4)]),
        "theta": state["theta"],
    }

    return refined_grid, refined_state, len(candidates)


def adaptive_refine_and_reevaluate(
    grid: dict,
    state: dict,
    terrain_bundle: dict,
    threshold: float = 0.50,
    max_depth: int = 2,
    max_cells_per_pass: int = 450,
) -> tuple[dict, dict, dict, dict]:
    """
    Iteratively refine high-risk spatial units up to max_depth and re-evaluate
    hydrological flow propagation and multi-hazard probabilities on the newly
    constructed multi-resolution directed terrain graph G_refined (Claim 8).
    """
    cur_grid = grid
    cur_state = state
    total_split = 0
    passes = 0

    for _ in range(max_depth):
        cur_grid, cur_state, split_count = subdivide_high_risk_cells(
            cur_grid,
            cur_state,
            terrain_bundle,
            threshold=threshold,
            max_depth=max_depth,
            max_cells_to_split=max_cells_per_pass,
        )
        if split_count == 0:
            break

        passes += 1
        total_split += split_count

        # Rebuild multi-resolution directed terrain graph & re-evaluate physics (Claim 8)
        cur_graph = build_downhill_graph(cur_grid)
        for _prop in range(2):
            cur_state["flood_index"] = compute_flood_index(
                cur_state["memory"],
                cur_grid["slope"],
                cur_grid["flow_acc"],
                cur_graph,
                cur_state["flood_index"],
            )
        cur_state["saturation"] = compute_saturation(cur_state["memory"], cur_state["flood_index"])
        cur_state["landslide_stress"] = compute_landslide_stress(
            cur_state["saturation"],
            cur_grid["slope"],
            cur_grid["curvature"],
            cur_grid["resistance"],
        )
        probs = compute_composite_and_probabilities(
            cur_state["flood_index"],
            cur_state["landslide_stress"],
            cur_state["memory"],
            cur_grid["slope"],
            cur_state["last_rain"],
            cur_state["saturation"],
            theta=cur_state["theta"],
        )
        cur_state.update(probs)

    if passes == 0:
        cur_graph = build_downhill_graph(cur_grid)

    levels, counts = np.unique(cur_grid["level"], return_counts=True)
    level_breakdown = {f"L{int(lv)}": int(cnt) for lv, cnt in zip(levels, counts)}

    refine_info = {
        "cells_split": int(total_split),
        "refinement_passes": int(passes),
        "threshold_used": float(threshold),
        "level_breakdown": level_breakdown,
    }
    return cur_grid, cur_state, cur_graph, refine_info
