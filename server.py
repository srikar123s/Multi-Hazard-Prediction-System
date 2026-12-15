import csv
import gc
import json
import os
from pathlib import Path
from typing import Optional

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from core.terrain import REGION_CONFIG
from main import run_digital_twin
from services.state_store import state_store_backend, state_store_dir


BASE_DIR = Path(__file__).resolve().parent
OUTPUTS_DIR = BASE_DIR / "outputs"
DATA_DIR = BASE_DIR / "data"
ML_DIR = BASE_DIR / "ml_models"
FRONTEND_DIST = BASE_DIR / "frontend" / "dist"

OUTPUTS_DIR.mkdir(parents=True, exist_ok=True)

app = FastAPI(title="TerrainTwin Studio — Adaptive Terrain Graph API", version="2.2.0")

_DEFAULT_ORIGINS = "http://localhost:5173,http://127.0.0.1:5173,http://localhost:8345,http://127.0.0.1:8345"
_ALLOWED_ORIGINS = [
    o.strip()
    for o in os.environ.get("ALLOWED_ORIGINS", _DEFAULT_ORIGINS).split(",")
    if o.strip()
]
_ALLOWED_ORIGIN_REGEX = os.environ.get("ALLOWED_ORIGIN_REGEX", "")

app.add_middleware(GZipMiddleware, minimum_size=1000)
app.add_middleware(
    CORSMiddleware,
    allow_origins=_ALLOWED_ORIGINS,
    allow_origin_regex=_ALLOWED_ORIGIN_REGEX or None,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.mount("/outputs", StaticFiles(directory=str(OUTPUTS_DIR)), name="outputs")

_RESULT_CACHE: dict[str, dict] = {}
_GRAPH_REGISTRY: dict[str, dict] = {}


class SimulationRequest(BaseModel):
    region: str = "uttarakhand"
    mode: str = "historical"
    rainfall: float = Field(default=100.0, ge=0.0, le=500.0)
    duration_days: int = Field(default=7, ge=1, le=30)
    initial_saturation: float = Field(default=0.15, ge=0.0, le=1.0)
    refine_threshold: float = Field(default=0.48, ge=0.1, le=0.95)
    max_depth: int = Field(default=2, ge=1, le=3)
    start_date: Optional[str] = None
    end_date: Optional[str] = None
    generate_plots: bool = False
    force_refresh: bool = False


@app.get("/api/health")
def health():
    try:
        import xgboost  # noqa: F401
        import sklearn  # noqa: F401
        ml_runtime_ok = True
    except Exception:
        ml_runtime_ok = False

    backend = state_store_backend()
    state_dir = state_store_dir(BASE_DIR) if backend == "local" else None
    persisted_regions = [
        p.stem.replace("twin_state_", "")
        for p in state_dir.glob("twin_state_*.npz")
    ] if state_dir is not None else []

    return {
        "status": "ok",
        "regions": list(REGION_CONFIG.keys()),
        "modes": ["historical", "live", "dynamic"],
        "ml_runtime_available": ml_runtime_ok,
        "ml_artifact_exists": (ML_DIR / "ml_risk_model.pkl").exists(),
        "state_store_backend": backend,
        "state_store_dir": str(state_dir) if state_dir is not None else None,
        "persisted_states": persisted_regions,
    }


@app.get("/api/ml-status")
def ml_status():
    """Honest report of ML artifact & runtime dependency availability."""
    feat_csv = ML_DIR / "feature_importance.csv"
    importances = []
    if feat_csv.exists():
        with open(feat_csv, "r", encoding="utf-8") as f:
            for row in csv.DictReader(f):
                importances.append({
                    "feature": row.get("feature"),
                    "importance": round(float(row.get("importance", 0.0)), 4),
                })

    try:
        import xgboost  # noqa: F401
        import sklearn  # noqa: F401
        runtime_ready = True
    except Exception:
        runtime_ready = False

    return {
        "artifact_present": (ML_DIR / "ml_risk_model.pkl").exists(),
        "runtime_ready": runtime_ready,
        "active_engine": "Physics-Based Adaptive Terrain Graph" if not runtime_ready else "Hybrid Physics + XGBoost",
        "reason": None if runtime_ready else "xgboost and scikit-learn are not installed in the active Python environment; using calibrated physics engine.",
        "documented_features": importances,
    }


@app.get("/api/progress")
async def get_progress():
    progress_file = OUTPUTS_DIR / "progress.json"
    if progress_file.exists():
        try:
            with open(progress_file, "r", encoding="utf-8") as f:
                return json.load(f)
        except Exception:
            pass
    return {"progress": 0, "status": "Ready"}


@app.get("/api/events/{region}")
def get_historical_events(region: str):
    if region not in REGION_CONFIG:
        raise HTTPException(status_code=400, detail="Invalid region")

    csv_path = DATA_DIR / "finalss_india_flood_landslide.csv"
    if not csv_path.exists():
        return {"region": region, "total_dataset_rows": 0, "count": 0, "events": []}

    min_lat, max_lat, min_lon, max_lon = REGION_CONFIG[region]["strict_bbox"]
    events = []
    total_rows = 0
    with open(csv_path, "r", encoding="utf-8", errors="ignore") as f:
        reader = csv.DictReader(f)
        for row in reader:
            total_rows += 1
            try:
                lat = float(row.get("latitude") or "")
                lon = float(row.get("longitude") or "")
            except ValueError:
                continue
            if min_lat <= lat <= max_lat and min_lon <= lon <= max_lon:
                events.append({
                    "type": (row.get("disaster_type") or "unknown").strip().lower(),
                    "year": row.get("year") or "",
                    "location": (row.get("location") or "Unknown").strip(),
                    "lat": round(lat, 4),
                    "lon": round(lon, 4),
                })

    return {
        "region": region,
        "total_dataset_rows": total_rows,
        "count": len(events),
        "events": events[:300],
    }


@app.get("/api/graph-neighbors")
def get_graph_neighbors(sim_id: str, cell_id: int):
    """Return actual upstream and downstream terrain graph neighbors for a node."""
    entry = _GRAPH_REGISTRY.get(sim_id)
    if not entry:
        raise HTTPException(status_code=404, detail="Simulation graph not in active registry")

    grid = entry["grid"]
    graph = entry["graph"]
    state = entry["state"]
    n = len(grid["cell_id"])
    if cell_id < 0 or cell_id >= n:
        raise HTTPException(status_code=400, detail="Invalid cell_id")

    src = graph["src"]
    dst = graph["dst"]
    up_ids = src[dst == cell_id].tolist()
    down_ids = dst[src == cell_id].tolist()

    def _node_summary(idx: int):
        return {
            "cell_id": int(idx),
            "lat": round(float(grid["lat"][idx]), 4),
            "lon": round(float(grid["lon"][idx]), 4),
            "elev": round(float(grid["elevation"][idx]), 1),
            "slope": round(float(grid["slope"][idx]), 2),
            "flood": round(float(state["flood_prob"][idx]), 4),
            "probability": round(float(state["probability"][idx]), 4),
            "level": int(grid["level"][idx]),
        }

    return {
        "node": _node_summary(cell_id),
        "upstream": [_node_summary(i) for i in up_ids[:12]],
        "downstream": [_node_summary(i) for i in down_ids[:12]],
    }


@app.post("/api/simulate")
def simulate(req: SimulationRequest):
    if req.region not in REGION_CONFIG:
        raise HTTPException(status_code=400, detail=f"Invalid region: {req.region}")
    if req.mode not in ("historical", "live", "dynamic"):
        raise HTTPException(status_code=400, detail=f"Invalid mode: {req.mode}")
    if req.mode == "historical":
        for dt_label, dt_val in (("start_date", req.start_date), ("end_date", req.end_date)):
            if dt_val is not None and not ("2018-08-01" <= dt_val <= "2018-08-30"):
                raise HTTPException(
                    status_code=400,
                    detail=f"Unsupported {dt_label} '{dt_val}'. Available CHIRPS archive is 2018-08-01 to 2018-08-30.",
                )

    cache_key = f"{req.region}:{req.mode}:{req.start_date}:{req.end_date}:{req.refine_threshold}:{req.generate_plots}"
    if req.mode == "historical" and not req.force_refresh and cache_key in _RESULT_CACHE:
        cached = _RESULT_CACHE[cache_key]
        return {**cached, "cacheHit": True}

    try:
        result = run_digital_twin(
            region=req.region,
            mode=req.mode,
            rain_input=req.rainfall,
            duration_days=req.duration_days,
            initial_saturation=req.initial_saturation,
            refine_threshold=req.refine_threshold,
            max_depth=req.max_depth,
            skip_plots=not req.generate_plots,
            base_dir=BASE_DIR,
            start_date=req.start_date,
            end_date=req.end_date,
            force_refresh=req.force_refresh,
        )
        runtime_objs = result.pop("_runtime", None)
        sim_id = result["stats"]["simId"]
        if runtime_objs:
            _GRAPH_REGISTRY[sim_id] = runtime_objs
            if len(_GRAPH_REGISTRY) > 3:
                oldest = next(iter(_GRAPH_REGISTRY))
                _GRAPH_REGISTRY.pop(oldest, None)

        if req.mode == "historical":
            _RESULT_CACHE[cache_key] = result
            if len(_RESULT_CACHE) > 2:
                oldest_key = next(iter(_RESULT_CACHE))
                _RESULT_CACHE.pop(oldest_key, None)
        gc.collect()
        return {**result, "cacheHit": False}
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc))
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Simulation failed: {exc}")


@app.post("/api/generate-plots")
def generate_plots(req: SimulationRequest):
    req.generate_plots = True
    req.force_refresh = True
    return simulate(req)


@app.get("/api/geojson")
def get_geojson(region: str, mode: str):
    if region not in REGION_CONFIG or mode not in ("historical", "live", "dynamic"):
        raise HTTPException(status_code=400, detail="Invalid region or mode")
    path = OUTPUTS_DIR / f"{region}_{mode}.geojson"
    if not path.exists():
        raise HTTPException(status_code=404, detail="GeoJSON not yet generated")
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


if FRONTEND_DIST.exists():
    assets_dir = FRONTEND_DIST / "assets"
    if assets_dir.exists():
        app.mount("/assets", StaticFiles(directory=str(assets_dir)), name="assets")

    @app.get("/{full_path:path}")
    async def serve_spa(full_path: str):
        candidate = FRONTEND_DIST / full_path
        if full_path and candidate.exists() and candidate.is_file():
            return FileResponse(str(candidate))
        return FileResponse(str(FRONTEND_DIST / "index.html"))


if __name__ == "__main__":
    import uvicorn
    port = int(os.environ.get("PORT", 8345))
    uvicorn.run(app, host="0.0.0.0", port=port)
