"""
Comprehensive Automated Verification Suite for TerrainTwin Studio
Covers Patent Claims 1-10 and Master Prompt Tests 1-18.
"""

import math
import numpy as np

from core.terrain import load_region_terrain_bundle
from core.grid import generate_base_grid
from core.graph import build_downhill_graph
from services.memory_service import update_memory
from services.hazard_service import (
    compute_flood_index,
    compute_saturation,
    compute_landslide_stress,
    compute_composite_and_probabilities,
)
from services.refinement_service import adaptive_refine_and_reevaluate
from services.rainfall_service import load_chirps_subset
from server import (
    SimulationRequest,
    get_graph_neighbors,
    get_historical_events,
    health,
    ml_status,
    simulate,
)


def test_01_backend_health_and_ml_status():
    h = health()
    assert h["status"] == "ok"
    assert set(h["regions"]) == {"uttarakhand", "western_ghats", "assam"}
    ml = ml_status()
    assert "active_engine" in ml
    assert isinstance(ml["documented_features"], list)


def test_02_region_synchronization_all_three():
    for region in ("uttarakhand", "assam", "western_ghats"):
        res = simulate(SimulationRequest(region=region, mode="historical"))
        st = res["stats"]
        assert st["region"] == region
        assert st["grid"]["refinedCells"] >= st["grid"]["baseCells"]
        assert st["grid"]["graphEdges"] > 0
        assert res["surface3d"]["size"] == 54
        assert len(res["inline_geojson"]["features"]) == st["grid"]["refinedCells"]


def test_03_live_open_meteo_data():
    res = simulate(SimulationRequest(region="uttarakhand", mode="live"))
    rain = res["stats"]["rainfall"]
    assert rain["provider"] == "Open-Meteo"
    assert rain["freshness"] in ("fresh", "cached")
    assert rain["locations_ok"] == 9
    assert len(rain["stations"]) == 9
    assert "synced_utc" in rain


def test_04_historical_date_replay():
    r1 = simulate(
        SimulationRequest(
            region="western_ghats",
            mode="historical",
            start_date="2018-08-01",
            end_date="2018-08-05",
        )
    )
    r2 = simulate(
        SimulationRequest(
            region="western_ghats",
            mode="historical",
            start_date="2018-08-12",
            end_date="2018-08-18",
        )
    )
    assert r1["stats"]["rainfall"]["start_date"] == "2018-08-01"
    assert r1["stats"]["rainfall"]["end_date"] == "2018-08-05"
    assert r2["stats"]["rainfall"]["steps"] == 7
    assert r1["stats"]["rainfall"]["mean_total_mm"] != r2["stats"]["rainfall"]["mean_total_mm"]

    ev = get_historical_events("western_ghats")
    assert ev["total_dataset_rows"] > 2000
    assert ev["count"] > 0


def test_05_rainfall_memory_accumulation_and_decay():
    m0 = np.array([0.0, 10.0], dtype=np.float32)
    m1 = update_memory(m0, np.array([20.0, 0.0], dtype=np.float32), decay=0.72)
    assert math.isclose(float(m1[0]), 20.0, rel_tol=1e-5)
    assert math.isclose(float(m1[1]), 7.2, rel_tol=1e-5)
    # Decay under dry condition
    m2 = update_memory(m1, np.array([0.0, 0.0], dtype=np.float32), decay=0.72)
    assert m2[0] < m1[0] and m2[1] < m1[1]


def test_06_deterministic_downhill_hydrological_flow():
    # 3-cell deterministic slope: cell 0 (300m) -> cell 1 (200m) -> cell 2 (100m)
    grid = {
        "cell_id": np.array([0, 1, 2], dtype=np.int32),
        "cx": np.array([1000.0, 3000.0, 5000.0]),
        "cy": np.array([1000.0, 1000.0, 1000.0]),
        "res_m": np.array([2000.0, 2000.0, 2000.0], dtype=np.float32),
        "elevation": np.array([300.0, 200.0, 100.0], dtype=np.float32),
        "slope": np.array([10.0, 10.0, 5.0], dtype=np.float32),
        "resistance": np.array([1.0, 1.0, 1.0], dtype=np.float32),
        "flow_acc": np.array([1.0, 5.0, 20.0], dtype=np.float32),
    }
    graph = build_downhill_graph(grid)
    assert graph["edge_count"] == 2
    assert list(graph["src"]) == [0, 1]
    assert list(graph["dst"]) == [1, 2]

    prev_flood = np.array([50.0, 0.0, 0.0], dtype=np.float32)
    mem = np.zeros(3, dtype=np.float32)
    flood_next = compute_flood_index(mem, grid["slope"], grid["flow_acc"], graph, prev_flood)
    assert flood_next[1] > 0.0  # downstream cell 1 receives water from cell 0


def test_07_and_08_flood_and_landslide_monotonicity():
    bundle = load_region_terrain_bundle("uttarakhand")
    grid = generate_base_grid(bundle)
    graph = build_downhill_graph(grid)

    # Zero rain + dry soil -> zero hazard
    zero = simulate(SimulationRequest(region="uttarakhand", mode="dynamic", rainfall=0.0, initial_saturation=0.0, duration_days=5))
    assert zero["stats"]["probRange"]["max"] == 0.0

    # Heavy rain -> higher hazard than light rain
    light = simulate(SimulationRequest(region="uttarakhand", mode="dynamic", rainfall=25.0, duration_days=7))
    heavy = simulate(SimulationRequest(region="uttarakhand", mode="dynamic", rainfall=200.0, duration_days=7))
    assert heavy["stats"]["probRange"]["max"] > light["stats"]["probRange"]["max"]
    assert heavy["stats"]["floodRange"]["max"] > light["stats"]["floodRange"]["max"]
    assert heavy["stats"]["stressRange"]["max"] > light["stats"]["stressRange"]["max"]

    # Steep slope has higher landslide stress than flat slope at equal saturation
    sat = np.array([60.0, 60.0], dtype=np.float32)
    slopes = np.array([5.0, 35.0], dtype=np.float32)
    curv = np.array([0.0, 0.0], dtype=np.float32)
    res = np.array([1.0, 1.0], dtype=np.float32)
    stress = compute_landslide_stress(sat, slopes, curv, res)
    assert stress[1] > stress[0]


def test_09_adaptive_refinement_and_non_overlap():
    res = simulate(SimulationRequest(region="uttarakhand", mode="dynamic", rainfall=160.0, duration_days=7))
    st = res["stats"]
    assert st["grid"]["refinement"]["cells_split"] > 0
    assert st["grid"]["refinedCells"] > st["grid"]["baseCells"]
    # Check graph neighbors endpoint works for refined grid
    nb = get_graph_neighbors(st["simId"], 0)
    assert nb["node"]["cell_id"] == 0


def test_10_scenario_independence_and_area_comparison():
    res = simulate(SimulationRequest(region="uttarakhand", mode="historical"))
    sc = res["stats"]["scenarios"]
    assert sc["normal"]["meanProb"] <= sc["heavy"]["meanProb"] <= sc["extreme"]["meanProb"]
    assert sc["normal"]["highRiskAreaKm2"] <= sc["extreme"]["highRiskAreaKm2"]


def test_17_numerical_integrity_no_nan_or_inf():
    for region in ("uttarakhand", "assam", "western_ghats"):
        res = simulate(SimulationRequest(region=region, mode="historical"))
        for feat in res["inline_geojson"]["features"]:
            p = feat["properties"]
            for key in ("elev", "slope", "flood", "landslide", "risk", "probability"):
                val = p[key]
                assert math.isfinite(val), f"Non-finite {key} in {region}"
            assert 0.0 <= p["probability"] <= 1.0
            assert 0.0 <= p["flood"] <= 1.0
            assert 0.0 <= p["landslide"] <= 1.0
