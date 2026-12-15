"""
Deep Engineering Verification Script for TerrainTwin Studio.
Captures actual runtime evidence across Live Open-Meteo, XGBoost Hybrid,
Adaptive Refinement (parent -> 4 children), Scenarios (3 regions), and Error Recovery.
"""

import json
from unittest.mock import patch
import numpy as np
from fastapi import HTTPException
from pydantic import ValidationError

from core.terrain import REGION_CONFIG, load_region_terrain_bundle
from core.grid import generate_base_grid
from core.graph import build_downhill_graph
from services.live_rainfall_service import _LIVE_CACHE, fetch_live_rainfall_grid
from services.hazard_service import run_temporal_simulation, predict_ml_batch
from services.refinement_service import subdivide_high_risk_cells, adaptive_refine_and_reevaluate
from server import SimulationRequest, simulate


def section_1_live_pipeline():
    print("\n=== 1. LIVE PIPELINE VERIFICATION (ALL 3 REGIONS) ===")
    _LIVE_CACHE.clear()
    for r in ("uttarakhand", "assam", "western_ghats"):
        res = simulate(SimulationRequest(region=r, mode="live", force_refresh=True))
        rm = res["stats"]["rainfall"]
        print(
            f"[{r}] provider={rm['provider']} freshness={rm['freshness']} "
            f"ok={rm['locations_ok']}/9 fail={rm['locations_failed']} "
            f"data_ts={rm['data_timestamp']} synced={rm['synced_utc']} "
            f"latest_mm_h={rm['latest_rainfall_mm']} mean_7d={rm['mean_total_mm']} "
            f"soil_moisture={rm['mean_soil_moisture']} peakP={res['stats']['probRange']['max']}"
        )
        # Re-query without force_refresh -> must be cached and NOT double-count
        res_cached = simulate(SimulationRequest(region=r, mode="live", force_refresh=False))
        assert res_cached["stats"]["rainfall"]["freshness"] == "cached"
        assert res_cached["stats"]["probRange"]["max"] == res["stats"]["probRange"]["max"]
        print(f"  -> Re-query cache_status={res_cached['stats']['rainfall']['cache_status']} (peakP unchanged: {res_cached['stats']['probRange']['max']})")

    # Simulate network disconnection WITH stale cache -> degraded cached fallback
    with patch("services.live_rainfall_service.requests.get", side_effect=ConnectionError("Simulated network down")):
        res_deg = simulate(SimulationRequest(region="uttarakhand", mode="live", force_refresh=True))
        assert res_deg["stats"]["rainfall"]["freshness"] == "cached"
        assert "error_detail" in res_deg["stats"]["rainfall"]
        print(f"  -> Disconnected WITH cache: freshness={res_deg['stats']['rainfall']['freshness']} err={res_deg['stats']['rainfall']['error_detail']}")

        # Simulate network disconnection WITHOUT cache -> must raise HTTP 503 (never fake fresh!)
        _LIVE_CACHE.clear()
        try:
            simulate(SimulationRequest(region="uttarakhand", mode="live", force_refresh=True))
            raise AssertionError("Expected HTTPException 503")
        except HTTPException as exc:
            assert exc.status_code == 503
            print(f"  -> Disconnected WITHOUT cache: HTTP {exc.status_code} ({exc.detail[:70]}...)")


def section_2_xgboost_verification():
    print("\n=== 2. XGBOOST HYBRID VERIFICATION ===")
    res = simulate(SimulationRequest(region="uttarakhand", mode="historical"))
    st = res["stats"]
    print(f"operatingMode={st['operatingMode']} mlActive={st['mlActive']} mlMeanScore={st['mlMeanScore']}")
    feats = res["inline_geojson"]["features"]
    sample_cells = sorted(feats, key=lambda f: f["properties"]["probability"], reverse=True)[:3]
    for f in sample_cells:
        p = f["properties"]
        print(
            f"  Cell #{p['cell_id']} (Lv {p['level']}): physics={p['physics_score']} "
            f"xgboost={p['ml_score']} weight='{p['hybrid_weight']}' final={p['probability']}"
        )
        assert p["ml_score"] is not None
        expected = round(0.70 * p["physics_score"] + 0.30 * p["ml_score"], 4)
        assert abs(p["probability"] - expected) <= 0.002


def section_4_adaptive_refinement_deep_dive():
    print("\n=== 4. ADAPTIVE REFINEMENT DEEP DIVE (PARENT -> 4 CHILDREN) ===")
    bundle = load_region_terrain_bundle("uttarakhand")
    base_grid = generate_base_grid(bundle)
    base_graph = build_downhill_graph(base_grid)
    n = len(base_grid["cell_id"])
    rain_steps = np.full((7, n), 140.0, dtype=np.float32)
    base_state, _ = run_temporal_simulation(base_grid, base_graph, rain_steps, initial_saturation=0.15)

    # Pick highest-risk parent cell
    p_idx = int(np.argmax(base_state["probability"]))
    p_id = int(base_grid["cell_id"][p_idx])
    p_area = float((base_grid["res_m"][p_idx] / 1000.0) ** 2)
    p_up = base_graph["src"][base_graph["dst"] == p_idx].tolist()
    p_dn = base_graph["dst"][base_graph["src"] == p_idx].tolist()
    print(
        f"Parent Cell #{p_id}: area={p_area:.2f} km2 elev={base_grid['elevation'][p_idx]:.1f}m "
        f"slope={base_grid['slope'][p_idx]:.2f}deg mem={base_state['memory'][p_idx]:.2f} "
        f"sat={base_state['saturation'][p_idx]:.2f} res={base_grid['resistance'][p_idx]:.3f} "
        f"flood={base_state['flood_index'][p_idx]:.2f} slide={base_state['landslide_stress'][p_idx]:.2f} "
        f"prob={base_state['probability'][p_idx]:.4f} up={p_up} down={p_dn}"
    )

    ref_grid, ref_state, ref_graph, info = adaptive_refine_and_reevaluate(
        base_grid, base_state, bundle, threshold=0.48, max_depth=1, max_cells_per_pass=6000
    )
    children = np.where(ref_grid["parent_id"] == p_id)[0]
    if len(children) == 0:
        # Fallback to first parent that split if p_id was below cutoff
        p_id = int(ref_grid["parent_id"][ref_grid["level"] == 1][0])
        children = np.where(ref_grid["parent_id"] == p_id)[0]
    assert len(children) == 4, f"Expected 4 children, got {len(children)}"
    child_area_sum = sum(float((ref_grid["res_m"][c] / 1000.0) ** 2) for c in children)
    assert abs(child_area_sum - p_area) < 1e-4
    print(f"Refined into {len(children)} children (total area={child_area_sum:.2f} km2, parent={p_area:.2f} km2):")
    for c in children:
        c_up = ref_graph["src"][ref_graph["dst"] == c].tolist()
        c_dn = ref_graph["dst"][ref_graph["src"] == c].tolist()
        print(
            f"  Child #{ref_grid['cell_id'][c]} (Lv {ref_grid['level'][c]}): "
            f"area={(ref_grid['res_m'][c]/1000)**2:.2f} km2 elev={ref_grid['elevation'][c]:.1f}m "
            f"slope={ref_grid['slope'][c]:.2f}deg mem={ref_state['memory'][c]:.2f} "
            f"flood={ref_state['flood_index'][c]:.2f} slide={ref_state['landslide_stress'][c]:.2f} "
            f"prob={ref_state['probability'][c]:.4f} up={len(c_up)} down={len(c_dn)}"
        )
        # Verify intensive variables were NOT divided by 4
        assert ref_state["memory"][c] > 0.5 * base_state["memory"][p_idx]


def section_6_scenarios_all_regions():
    print("\n=== 6. SCENARIO COMPARISON (ALL 3 REGIONS) ===")
    for r in ("uttarakhand", "assam", "western_ghats"):
        res = simulate(SimulationRequest(region=r, mode="historical"))
        sc = res["stats"]["scenarios"]
        print(f"Region: {r} (base={res['stats']['grid']['baseCells']})")
        for k in ("normal", "heavy", "extreme"):
            s = sc[k]
            print(
                f"  {k:7s}: meanP={s['meanProb']:.4f} maxP={s['maxProb']:.4f} "
                f"meanFlood={s['meanFlood']:.4f} meanSlide={s['meanLandslide']:.4f} "
                f"sat={s['meanSaturation']:.2f} area={s['highRiskAreaKm2']} km2 "
                f"cells={s['totalCells']} levels={s['levels']} ms={s['computeMs']}"
            )


def section_9_error_recovery():
    print("\n=== 9. ERROR RECOVERY & INPUT VALIDATION ===")
    for label, kwargs in [
        ("Invalid region", {"region": "mars", "mode": "historical"}),
        ("Invalid date", {"region": "uttarakhand", "mode": "historical", "start_date": "2020-01-01"}),
    ]:
        try:
            simulate(SimulationRequest(**kwargs))
            raise AssertionError(f"Expected HTTPException for {label}")
        except HTTPException as exc:
            print(f"  PASS {label}: HTTP {exc.status_code} -> {exc.detail}")

    try:
        SimulationRequest(region="uttarakhand", mode="dynamic", rainfall=-50.0)
        raise AssertionError("Expected ValidationError for negative rainfall")
    except ValidationError:
        print("  PASS Negative rainfall rejected by Pydantic schema")


if __name__ == "__main__":
    section_1_live_pipeline()
    section_2_xgboost_verification()
    section_4_adaptive_refinement_deep_dive()
    section_6_scenarios_all_regions()
    section_9_error_recovery()
    print("\nALL DEEP VERIFICATION CHECKS PASSED!")
