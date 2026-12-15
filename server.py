import csv
import json
import os
from pathlib import Path

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from core.terrain import REGION_CONFIG
from main import run_digital_twin


BASE_DIR = Path(__file__).resolve().parent
OUTPUTS_DIR = BASE_DIR / "outputs"
DATA_DIR = BASE_DIR / "data"
FRONTEND_DIST = BASE_DIR / "frontend" / "dist"

OUTPUTS_DIR.mkdir(parents=True, exist_ok=True)

app = FastAPI(title="Adaptive Terrain Graph Multi-Hazard Digital Twin API", version="2.0.0")

app.add_middleware(GZipMiddleware, minimum_size=1000)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.mount("/outputs", StaticFiles(directory=str(OUTPUTS_DIR)), name="outputs")

# Fast in-process memory cache for instant historical switches
_RESULT_CACHE: dict[str, dict] = {}


class SimulationRequest(BaseModel):
    region: str = "uttarakhand"
    mode: str = "historical"
    rainfall: float = 100.0
    duration_days: int = 7
    initial_saturation: float = 0.15
    refine_threshold: float = 0.48
    max_depth: int = 2
    generate_plots: bool = False
    force_refresh: bool = False


@app.get("/api/health")
def health():
    return {
        "status": "ok",
        "regions": list(REGION_CONFIG.keys()),
        "modes": ["historical", "live", "dynamic"],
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
        return {"region": region, "events": []}

    min_lat, max_lat, min_lon, max_lon = REGION_CONFIG[region]["strict_bbox"]
    events = []
    with open(csv_path, "r", encoding="utf-8", errors="ignore") as f:
        reader = csv.DictReader(f)
        for row in reader:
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

    return {"region": region, "count": len(events), "events": events[:300]}


@app.post("/api/simulate")
def simulate(req: SimulationRequest):
    if req.region not in REGION_CONFIG:
        raise HTTPException(status_code=400, detail="Invalid region")
    if req.mode not in ("historical", "live", "dynamic"):
        raise HTTPException(status_code=400, detail="Invalid mode")

    cache_key = f"{req.region}:{req.mode}:{req.generate_plots}"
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
        )
        if req.mode == "historical":
            _RESULT_CACHE[cache_key] = result
        return {**result, "cacheHit": False}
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
    uvicorn.run(app, host="0.0.0.0", port=8345)
