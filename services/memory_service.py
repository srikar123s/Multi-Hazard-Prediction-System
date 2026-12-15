import numpy as np


def update_memory(prev_memory: np.ndarray, rainfall: np.ndarray, decay: float = 0.72) -> np.ndarray:
    """
    Rainfall Memory Computation Module (108):
    Temporal accumulation and exponential decay function (Patent [0024], [0100]):
        M(t) = decay * M(t - 1) + Rain(t)
    """
    return (decay * prev_memory + rainfall).astype(np.float32)
