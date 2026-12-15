import numpy as np


def initialize_state(grid: dict, initial_saturation: float = 0.0) -> dict:
    """
    Initialize Digital Twin system state for all spatial units in the terrain graph.
    """
    n = len(grid["cell_id"])
    init_mem = np.full(n, float(initial_saturation) * 40.0, dtype=np.float32)

    return {
        "memory": init_mem,
        "flood_index": np.zeros(n, dtype=np.float32),
        "saturation": np.full(n, float(initial_saturation), dtype=np.float32),
        "resistance": grid["resistance"].astype(np.float32),
        "landslide_stress": np.zeros(n, dtype=np.float32),
        "hazard_index": np.zeros(n, dtype=np.float32),
        "composite_risk": np.zeros(n, dtype=np.float32),
        "probability": np.zeros(n, dtype=np.float32),
        "theta": 0.25,
    }


def update_digital_twin_state(prev_value: np.ndarray, delta: np.ndarray, blend: float = 1.0) -> np.ndarray:
    """
    Digital Twin state update S_{t+1} = S_t + Delta_D (Patent [0105]-[0106]).
    """
    return prev_value + blend * delta
