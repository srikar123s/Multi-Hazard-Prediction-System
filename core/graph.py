import numpy as np
from scipy.spatial import cKDTree
from scipy.sparse import csr_matrix


def build_downhill_graph(grid: dict) -> dict:
    """
    Terrain Graph Construction Module (104):
    Constructs directed terrain graph G = (V, E) where each spatial unit is a node
    and directed edges represent downhill hydrological flow relationships weighted by
    elevation gradient (e_i - e_j) and local flow constant k_i (Patent [0085]-[0086]).

    Uses scipy.spatial.cKDTree + scipy.sparse.csr_matrix for O(N log N) speed (<30 ms).
    """
    cx = grid["cx"]
    cy = grid["cy"]
    res_m = grid["res_m"]
    elev = grid["elevation"]
    resistance = grid["resistance"]
    n = len(cx)

    if n <= 1:
        empty = csr_matrix((n, n), dtype=np.float32)
        return {
            "W": empty,
            "W_T": empty,
            "src": np.array([], dtype=np.int32),
            "dst": np.array([], dtype=np.int32),
            "weights": np.array([], dtype=np.float32),
            "node_count": n,
            "edge_count": 0,
            "mean_out_degree": 0.0,
        }

    coords = np.column_stack((cx, cy))
    tree = cKDTree(coords)
    max_r = float(np.max(res_m)) * 1.55
    pairs = tree.query_pairs(r=max_r, output_type="ndarray")

    if len(pairs) == 0:
        empty = csr_matrix((n, n), dtype=np.float32)
        return {
            "W": empty,
            "W_T": empty,
            "src": np.array([], dtype=np.int32),
            "dst": np.array([], dtype=np.int32),
            "weights": np.array([], dtype=np.float32),
            "node_count": n,
            "edge_count": 0,
            "mean_out_degree": 0.0,
        }

    u = pairs[:, 0]
    v = pairs[:, 1]

    # True 8-connected spatial adjacency across arbitrary quadtree refinement levels
    dx = np.abs(cx[u] - cx[v])
    dy = np.abs(cy[u] - cy[v])
    adj_limit = 0.58 * (res_m[u] + res_m[v])
    is_adj = (dx <= adj_limit) & (dy <= adj_limit)

    u = u[is_adj]
    v = v[is_adj]

    de = elev[u] - elev[v]
    u_down = de > 0.0
    v_down = de < 0.0

    src = np.concatenate([u[u_down], v[v_down]]).astype(np.int32)
    dst = np.concatenate([v[u_down], u[v_down]]).astype(np.int32)
    grad = np.concatenate([de[u_down], -de[v_down]]).astype(np.float32)

    # Flow constant k_i inversely coupled to surface/terrain resistance (Patent [0086])
    k_node = np.clip(1.0 / (0.4 + resistance), 0.35, 1.25).astype(np.float32)
    raw_flow = k_node[src] * grad

    # Row-normalize outgoing flow weights per upstream node so mass transfer is stable
    out_sum = np.bincount(src, weights=raw_flow, minlength=n).astype(np.float32)
    norm_weights = raw_flow / np.maximum(out_sum[src], 1e-6)
    norm_weights = (norm_weights * k_node[src]).astype(np.float32)

    W = csr_matrix((norm_weights, (src, dst)), shape=(n, n), dtype=np.float32)
    W_T = W.T.tocsr()

    return {
        "W": W,
        "W_T": W_T,
        "src": src,
        "dst": dst,
        "weights": norm_weights,
        "node_count": n,
        "edge_count": int(len(src)),
        "mean_out_degree": float(len(src) / max(1, n)),
    }
