import numpy as np

from services.memory_service import update_memory
from core.state import initialize_state, update_digital_twin_state


def compute_flood_index(
    memory: np.ndarray,
    slope: np.ndarray,
    flow_acc: np.ndarray,
    graph: dict,
    prev_flood: np.ndarray,
    alpha1: float = 0.38,
    alpha2: float = 0.28,
    decay: float = 0.45,
) -> np.ndarray:
    """
    Flood Simulation Module (Patent [0109]):
    Computes water accumulation and downstream flood progression using the directed
    terrain graph W, rainfall memory, elevation-driven flow relationships, and slope.
    Uses CSR sparse matrix-vector multiplication for <0.2 ms execution.
    """
    flow_factor = np.log1p(np.maximum(flow_acc, 0.0))
    p90 = float(np.percentile(flow_acc, 90)) if len(flow_acc) > 0 else 0.0
    river_boost = np.where(flow_acc > p90, 1.40, 1.0).astype(np.float32)

    local_runoff = (
        alpha1
        * memory
        * (1.0 + 0.18 * flow_factor)
        * (1.0 / (1.0 + 0.06 * np.maximum(slope, 0.0)))
        * river_boost
    )

    upstream_inflow = graph["W_T"] @ prev_flood
    flood = decay * prev_flood + local_runoff + alpha2 * upstream_inflow
    return np.maximum(flood, 0.0).astype(np.float32)


def compute_saturation(memory: np.ndarray, flood: np.ndarray) -> np.ndarray:
    """
    Soil Saturation Estimation Module (Patent [0110]):
    Estimates soil saturation from cumulative rainfall memory and flood-related water accumulation.
    """
    return np.maximum(0.6 * memory + 0.4 * flood, 0.0).astype(np.float32)


def compute_landslide_stress(
    saturation: np.ndarray,
    slope: np.ndarray,
    curvature: np.ndarray,
    resistance: np.ndarray,
) -> np.ndarray:
    """
    Landslide Stress Computation Module (Patent [0111]):
    Estimates landslide susceptibility from terrain slope, soil saturation state,
    concavity, and terrain resistance characteristics.
    """
    critical_slope = 12.0
    curv_std = float(np.std(curvature)) + 1e-5
    concavity_boost = 1.0 + 0.30 * np.clip(-curvature / curv_std, 0.0, 2.0)

    stress = (
        saturation
        * (np.maximum(slope, 0.0) / critical_slope)
        * concavity_boost
        / np.maximum(resistance, 0.25)
    )
    return np.maximum(stress, 0.0).astype(np.float32)


def compute_hazard_index(
    rainfall_intensity: np.ndarray,
    saturation: np.ndarray,
    slope: np.ndarray,
    alpha: float = 0.35,
    beta: float = 0.40,
    gamma: float = 0.25,
) -> np.ndarray:
    """
    Hazard Risk Index formula (Patent [0103]-[0104]):
        H_i = alpha * r_i + beta * m_i + gamma * s_i
    Using physically bounded [0, 1] normalized environmental terms.
    """
    r_norm = 1.0 - np.exp(-np.maximum(rainfall_intensity, 0.0) / 80.0)
    m_norm = 1.0 - np.exp(-np.maximum(saturation, 0.0) / 140.0)
    s_norm = np.clip(np.maximum(slope, 0.0) / 45.0, 0.0, 1.0)
    return (alpha * r_norm + beta * m_norm + gamma * s_norm).astype(np.float32)


def _soft_normalize(values: np.ndarray, ref_scale: float) -> np.ndarray:
    """Physically grounded soft-saturation into [0, 1] that preserves zero at zero."""
    v = np.maximum(values, 0.0)
    return (v / (v + ref_scale)).astype(np.float32)


def compute_composite_and_probabilities(
    flood: np.ndarray,
    landslide: np.ndarray,
    memory: np.ndarray,
    slope: np.ndarray,
    rainfall_now: np.ndarray,
    saturation: np.ndarray,
    theta: float = 0.34,
    scale: float = 6.5,
    f_ref: float = 85.0,
    l_ref: float = 45.0,
) -> dict:
    """
    Composite Hazard Risk Estimation Module (Patent [0112]):
    Combines flood-related and landslide-related components into calibrated
    component probabilities, composite hazard index, and overall hazard probability.
    Uses fixed physical reference scales (f_ref, l_ref) so 0 mm produces 0 hazard
    and Normal / Heavy / Extreme rainfall scenarios scale monotonically.
    """
    # Moisture gate ensures near-zero hazard when memory and rainfall are negligible
    moisture_gate = (1.0 - np.exp(-np.maximum(memory, 0.0) / 24.0)).astype(np.float32)

    flood_prob = _soft_normalize(flood, f_ref) * moisture_gate
    landslide_prob = _soft_normalize(landslide, l_ref) * moisture_gate

    # Composite combines weighted sum + multi-hazard joint interaction term
    composite_risk = np.clip(
        0.55 * flood_prob + 0.45 * landslide_prob + 0.18 * (flood_prob * landslide_prob),
        0.0,
        1.0,
    ).astype(np.float32)

    hazard_index = compute_hazard_index(rainfall_now, saturation, slope) * moisture_gate

    # Sigmoid hazard probability calibrated around theta
    raw_sig = 1.0 / (1.0 + np.exp(-scale * (composite_risk - theta)))
    zero_baseline = 1.0 / (1.0 + np.exp(scale * theta))
    probability = np.clip(
        ((raw_sig - zero_baseline) / max(1.0 - zero_baseline, 1e-6)) * moisture_gate,
        0.0,
        1.0,
    ).astype(np.float32)

    return {
        "flood_prob": flood_prob,
        "landslide_prob": landslide_prob,
        "composite_risk": composite_risk,
        "hazard_index": hazard_index,
        "probability": probability,
    }


def run_temporal_simulation(
    grid: dict,
    graph: dict,
    rain_steps: np.ndarray,
    initial_saturation: float = 0.0,
    decay: float = 0.72,
    record_timeline: bool = True,
) -> tuple[dict, list]:
    """
    Execute multi-step digital twin evolution across T rainfall steps.
    rain_steps: shape (T, N) float32 array.
    Returns (final_state, timeline_metrics).
    """
    n = len(grid["cell_id"])
    state = initialize_state(grid, initial_saturation=initial_saturation)

    slope = grid["slope"]
    curvature = grid["curvature"]
    flow_acc = grid["flow_acc"]
    resistance = state["resistance"]

    timeline = []
    t_count = rain_steps.shape[0]
    last_rain = np.zeros(n, dtype=np.float32)

    for step_idx in range(t_count):
        rain_t = rain_steps[step_idx]
        last_rain = rain_t

        new_memory = update_memory(state["memory"], rain_t, decay=decay)
        new_flood = compute_flood_index(
            new_memory, slope, flow_acc, graph, state["flood_index"]
        )
        new_sat = compute_saturation(new_memory, new_flood)
        new_stress = compute_landslide_stress(new_sat, slope, curvature, resistance)

        # Digital twin state update S_{t+1} = S_t + Delta_D (Patent [0105]-[0106])
        state["memory"] = update_digital_twin_state(state["memory"], new_memory - state["memory"])
        state["flood_index"] = update_digital_twin_state(state["flood_index"], new_flood - state["flood_index"])
        state["saturation"] = update_digital_twin_state(state["saturation"], new_sat - state["saturation"])
        state["landslide_stress"] = update_digital_twin_state(state["landslide_stress"], new_stress - state["landslide_stress"])

        if record_timeline:
            probs = compute_composite_and_probabilities(
                state["flood_index"],
                state["landslide_stress"],
                state["memory"],
                slope,
                rain_t,
                state["saturation"],
                theta=state["theta"],
            )
            timeline.append({
                "step": step_idx + 1,
                "mean_rain_mm": float(np.mean(rain_t)),
                "max_rain_mm": float(np.max(rain_t)),
                "mean_prob": float(np.mean(probs["probability"])),
                "p95_prob": float(np.percentile(probs["probability"], 95)),
                "high_risk_cells": int(np.sum(probs["probability"] >= 0.50)),
                "extreme_risk_cells": int(np.sum(probs["probability"] >= 0.75)),
            })

    final_probs = compute_composite_and_probabilities(
        state["flood_index"],
        state["landslide_stress"],
        state["memory"],
        slope,
        last_rain,
        state["saturation"],
        theta=state["theta"],
    )
    state.update(final_probs)
    state["last_rain"] = last_rain

    # Self-calibration update on theta
    observed = (state["composite_risk"] > 0.65).astype(np.float32)
    err = float(np.mean(observed - state["probability"]))
    state["theta"] = float(np.clip(state["theta"] - 0.05 * err, 0.20, 0.55))

    return state, timeline


_ML_ARTIFACT_CACHE = {"loaded": False, "artifact": None}


def get_ml_artifact():
    if _ML_ARTIFACT_CACHE["loaded"]:
        return _ML_ARTIFACT_CACHE["artifact"]
    _ML_ARTIFACT_CACHE["loaded"] = True
    try:
        import pickle
        from pathlib import Path
        model_path = Path(__file__).resolve().parent.parent / "ml_models" / "ml_risk_model.pkl"
        if model_path.exists():
            with open(model_path, "rb") as f:
                _ML_ARTIFACT_CACHE["artifact"] = pickle.load(f)
    except Exception:
        _ML_ARTIFACT_CACHE["artifact"] = None
    return _ML_ARTIFACT_CACHE["artifact"]


def predict_ml_batch(
    flood_prob: np.ndarray,
    landslide_prob: np.ndarray,
    composite_risk: np.ndarray,
    rain_annual_mm: np.ndarray,
    rain_monsoon_mm: np.ndarray,
) -> np.ndarray | None:
    """Fast vectorized XGBoost/CalibratedClassifierCV batch inference (<25 ms)."""
    artifact = get_ml_artifact()
    if artifact is None:
        return None
    try:
        import pandas as pd
        model = artifact["model"]
        scaler = artifact["scaler"]
        cols = artifact["feature_cols"]

        rain_ann = np.maximum(rain_annual_mm, 1.0)
        rain_mon = np.maximum(rain_monsoon_mm, 0.0)
        data = {
            "flood_probability": flood_prob,
            "landslide_stress": landslide_prob,
            "composite_risk": composite_risk,
            "rain_annual_mm": rain_ann,
            "rain_monsoon_mm": rain_mon,
            "rain_variability_cv": np.full_like(flood_prob, 0.22),
            "flood_x_landslide": flood_prob * landslide_prob,
            "flood_plus_landslide": flood_prob + landslide_prob,
            "max_hazard": np.maximum(flood_prob, landslide_prob),
            "hazard_disagreement": np.abs(flood_prob - landslide_prob),
            "flood_x_rain_annual": flood_prob * rain_ann,
            "landslide_x_rain_monsoon": landslide_prob * rain_mon,
            "rain_intensity_ratio": rain_mon / (rain_ann + 1e-6),
            "flood_probability_log": np.log1p(flood_prob),
            "landslide_stress_log": np.log1p(landslide_prob),
        }
        df = pd.DataFrame({c: data.get(c, np.zeros_like(flood_prob)) for c in cols})
        scaled = scaler.transform(df)
        probs = model.predict_proba(scaled)[:, 1].astype(np.float32)
        return np.clip(probs, 0.0, 1.0)
    except Exception:
        return None
