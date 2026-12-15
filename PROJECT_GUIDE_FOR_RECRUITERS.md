# TerrainTwin Studio — Complete Project & Recruiter Explanation Guide

> **Live Production URL:** https://multi-hazard-prediction-system.vercel.app/  
> **Backend API:** https://multi-hazard-prediction-system.onrender.com  
> **Patent Reference:** Indian Patent Application No. **202641065384** (*Publication No. IN202641065384 A1*, *"Multi-hazard prediction system using adaptive terrain graph"*, Applicant: **Vellore Institute of Technology** — *pending application, not yet a granted patent*)

---

## 1. 30-Second Elevator Pitch (How to Introduce It to a Recruiter)

> *"I built **TerrainTwin Studio**, a full-stack geospatial Digital Twin web application based on my university patent application for predicting **floods and landslides** across Indian mountain and floodplain regions (Uttarakhand, Western Ghats, and Assam). Instead of running slow uniform grids over huge satellite maps, I modeled the terrain as a **directed downhill hydrological graph** using sparse matrices and added **risk-driven adaptive quadtree refinement**—automatically zooming computational resolution into high-risk areas while keeping safe areas coarse. I optimized the simulation pipeline from **over 5 minutes down to ~0.5–2 seconds**, integrated **live Open-Meteo weather-model data**, **CHIRPS historical rainfall**, and a **Hybrid Physics + XGBoost** model, and deployed the React + Leaflet + 3D WebGL frontend on **Vercel** with the FastAPI backend on **Render**."*

---

## 2. The Problem & Why This Project Is Unique

### Limitations of Traditional Hazard Tools
1. **Static & Uniform Grids:** Traditional GIS flood/landslide models use fixed-resolution grids. High resolution across an entire state wastes compute on flat/safe regions; coarse resolution misses localized steep slopes and narrow river valleys.
2. **Isolated Hazard Models:** Floods and landslides are often modeled separately, ignoring how **rainfall memory** (wet soil from prior days) and **upstream water runoff** trigger both hazards together.
3. **Slow Execution:** Processing raw satellite Digital Elevation Models (DEMs) and climate NetCDF files in Python loops can take several minutes per query—unusable for interactive decision support.

### Our Solution (Patent-Aligned Architecture)
- **Directed Terrain Graph (`G = (V, E)`):** Converts terrain cells into graph nodes connected by downhill edges weighted by elevation gradient and terrain resistance.
- **Persistent Rainfall Memory:** Tracks cumulative antecedent wetness with exponential decay (`M(t) = 0.72 * M(t - 1) + R(t)`).
- **Coupled Multi-Hazard Engine:** Simultaneously computes **Flood Susceptibility**, **Soil Saturation**, **Landslide Susceptibility**, and **Combined Hazard Score**.
- **Adaptive Quadtree Refinement:** Automatically subdivides high-risk cells (`probability >= threshold`) into 4 finer child cells (up to Level 2), re-samples finer DEM elevation/slope, rebuilds the graph, and re-evaluates localized hazards.

---

## 3. Tech Stack & Cloud Architecture

| Layer | Technologies Used | Purpose |
| :--- | :--- | :--- |
| **Frontend** | React 19, Vite, Leaflet (`L.canvas()`), Plotly.js WebGL (`surface` + `scatter3d`), Lucide Icons | Interactive 2D GIS maps, real-DEM 3D terrain simulation, charts, exports |
| **Backend API** | Python 3.10, FastAPI, Uvicorn (ASGI), Pydantic | High-speed REST API (`/api/simulate`, `/api/health`, `/api/graph-neighbors`, `/api/events`, `/api/ml-status`) |
| **Scientific & GIS Engine** | NumPy, SciPy (`csr_matrix`, `cKDTree`), Rasterio, Shapely, PyProj, Pandas | Sparse graph flow propagation, spatial indexing, DEM sampling, UTM↔WGS84 projection |
| **Machine Learning** | XGBoost, scikit-learn (`CalibratedClassifierCV`, `StandardScaler`) | Calibrated historical risk scoring (`ml_models/ml_risk_model.pkl`) blended `30%` with `70%` physics |
| **Data Sources** | SRTM DEM GeoTIFFs, `pysheds` flow accumulation, CHIRPS v2.0 NetCDF, Open-Meteo API, India Disaster CSV (`2,840` records) | Real topography, historical rainfall, live weather-model forecasts, historical ground-truth markers |
| **Deployment** | GitHub (Private Repo), **Vercel** (Frontend), **Render** (FastAPI Backend) | Production cloud hosting with env-based CORS (`ALLOWED_ORIGINS`), `VITE_API_BASE_URL`, and persistent state |

---

## 4. Key Engineering Optimization Story (5+ Minutes → Under 1 Second)

Recruiters love concrete performance numbers. Here is exactly how the runtime dropped from **>5 minutes** to **~0.5–1.2 seconds** locally (and **~4–5.6 seconds** over live cloud network on Render free tier):

1. **Bounded Spatial Clipping & Compact Caches:**
   - *Before:* Gridding full unclipped UTM rasters generated **1,074,439 cells** and **653 MB GeoJSON files**.
   - *After:* Clipped to exact regional bounding boxes (`Uttarakhand`, `Western Ghats`, `Assam`) and pre-extracted compact `.npz` terrain & CHIRPS bundles (**~20.6 MB total** across all 3 regions instead of **13+ GB** of raw `.tif`, `.npy`, and `.nc` files).
2. **Vectorized Sparse Matrix Flow (`scipy.sparse.csr_matrix`):**
   - *Before:* Python `for`-loops over `networkx.DiGraph` (millions of iterations per 30-day run).
   - *After:* `cKDTree` neighbor lookup + CSR sparse matrix-vector multiply (`W_T @ prev_flood`), cutting 30-day graph propagation to **~15–30 ms**.
3. **Vectorized Coordinate Transform & Direct Canvas Rendering:**
   - Batch-projected all cell corners from UTM to WGS84 in one `pyproj` call and rendered 7,000–11,000+ adaptive polygons smoothly at 60 FPS using Leaflet's HTML5 **Canvas** renderer (`L.canvas()`).
4. **Memory Management for Render Free Tier (`512 MB RAM`):**
   - Measured actual process memory: Startup `126.2 MB` RSS → Single region `312.8 MB` RSS → Bounded multi-region cache (`max 2` + `gc.collect()`): **`391.0 MB` RSS (`439.8 MB` Peak)**, fitting within Render's `512 MB` limit.

---

## 5. Complete Feature-by-Feature Breakdown

### A. Global Controls & Accessibility
- **3 Study Regions:** **Uttarakhand** (Himalayan steep terrain), **Western Ghats** (coastal escarpment & monsoon belt), and **Assam** (Brahmaputra floodplain). Switching regions synchronizes the DEM, map bounds, weather data, terrain graph, 3D surface, and historical events—with `AbortController` + request sequence IDs preventing stale responses from overwriting newer selections.
- **3 Strictly Separated Operating Modes:**
  1. **Live:** Real-time **Open-Meteo** data (past 5 days weather-model analysis + 48-hour forecast + `soil_moisture_0_to_7cm` + `temperature_2m`).
  2. **Historical:** Archived **CHIRPS v2.0** daily rainfall (August 1–30, 2018) with date-range replay.
  3. **What-If:** Hypothetical user-defined rainfall intensity, duration, initial soil wetness, and refinement threshold.
- **Simple View vs. Technical View Toggle:**
  - **Simple View (Default):** Plain-English labels & explanations so even a non-technical user or 5th-grade student understands (*"How Water Flows"*, *"Ground Wetness History"*, *"Smart Terrain Detail"*).
  - **Technical View:** Reveals patent module IDs (`100–114`), equations, graph edge counts, `θ` calibration, and execution timings.

### B. All 10 Application Sections
1. **Overview:** Welcoming summary, key metrics (rainfall, modeled peak danger, adaptive area count, update speed), Quick Layer Selector, and interactive regional map.
2. **Live Conditions:** Displays Open-Meteo live data (`Latest Hourly Rain`, `Estimated Soil Wetness %`, `9 / 9 Weather-Model Sampling Points`, `Mean Temp`), a 7-day rainfall bar chart, **Fresh / Cached / API Error** status badge, **Refresh Live Data** button, and provenance timestamps.
3. **Risk Maps:** Interactive Leaflet Canvas map with layer switching (`Combined Danger`, `Flood Risk`, `Landslide Risk`, `Weighted Risk Score`), **Side-by-Side Flood vs. Landslide Comparison**, probability filter slider, adaptive mesh border highlighting (`L1`/`L2`), historical disaster markers, clickable **Node Inspector** (showing `Physics Score`, `XGBoost Score`, `Final Combined`, `Elevation`, `Slope`), and **GeoJSON / CSV / Metadata** downloads.
4. **3D Terrain:** Interactive Plotly WebGL 3D real-DEM elevation surface synchronized to the active region and simulation state, with `Play / Pause / Restart` timeline, `Reset Camera`, vertical height slider, and toggleable 3D Flood & Landslide markers.
5. **How Water Flows (Terrain Graph):** Visualizes top downhill flow corridors and lets users click any cell (or use *Inspect High-Flow Node*) to see its exact **Upstream Neighbors** (green lines feeding water in) and **Downstream Neighbors** (red dashed lines draining out), paired with the **Ground Wetness History** timeline chart.
6. **Smart Terrain Detail (Adaptive Refinement):** Side-by-side **Before (Coarse Base Grid)** vs. **After (Adaptive Refined Grid)** maps proving that high-risk cells split into 4 child cells (conserving parent area, preserving intensive wetness, re-sampling finer DEM slopes, and rebuilding graph connectivity) while low-risk cells stay coarse.
7. **Scenario Lab (Patent Fig. 7):** Runs independent backend simulations for **Normal (30 mm/day)**, **Heavy (120 mm/day)**, **Extreme (240 mm/day)**, and **Custom** rainfall, comparing **Mean/Max Hazard**, **High-Risk Area (km²)**, **Refined Cell Counts**, **Soil Saturation**, and **Compute Time**.
8. **Historical Events:** Date-range replay over the supported **CHIRPS August 1–30, 2018** archive alongside a searchable table and map markers of recorded historical floods and landslides from India's disaster archive (`2,840` total rows).
9. **Research & Validation:** Interactive **Probability Histogram & CDF**, active engine disclosure (**Hybrid Physics + XGBoost (`CalibratedClassifierCV`)**, `70% Physics / 30% XGBoost`), core equations, and static publication PNG plot export.
10. **About & Help:** Guided step-by-step walkthrough, clear distinction between modeled risk vs. confirmed historical disasters, and research-prototype disclaimer.

---

## 6. Scientific Integrity & Engineering Safeguards (Great Interview Talking Points!)

- **Honest Live Data Handling:** Never fakes live weather. Explicitly labels Open-Meteo points as *gridded weather-model sampling points* (not physical gauges). If the API is unreachable without a cache, it returns **HTTP 503** rather than fabricating data.
- **No Double-Counting Across Restarts:** Persists rainfall memory (`memory`, `flood_index`, `saturation`) and Open-Meteo cache to disk (`STATE_STORE_DIR`) so state survives cloud server restarts, while checking `data_timestamp` so repeated queries with the same timestamp do not double-accumulate rain.
- **Physical Monotonicity & Area Conservation:** `0 mm` rain + dry soil produces `0.0` hazard; quadtree refinement preserves parent-child area (`4 × 6.25 km² = 25.00 km²`) without dividing intensive wetness variables by 4.
- **Automated Verification:** Backed by unit & integration tests (`tests/test_digital_twin.py` and `tests/run_deep_evidence.py`) plus live Chrome verification on both `localhost` and the deployed Vercel + Render URLs.

---

## 7. Quick Interview Q&A Cheat Sheet

- **Q: Why use a graph instead of just a CNN or XGBoost alone?**  
  *A: Flooding is inherently directional and topological—water from an upstream mountain cell flows into downstream valley cells. A directed downhill graph `G=(V,E)` models physical water propagation across neighboring cells, while XGBoost adds calibrated historical pattern recognition (`70% Physics + 30% XGBoost`).*
- **Q: Why quadtree adaptive refinement?**  
  *A: Running 1 km resolution everywhere is computationally expensive. Adaptive refinement keeps safe regions coarse and only subdivides cells exceeding threshold `T_h`, giving high local precision where it matters most.*
- **Q: How did you fit a geospatial Python app onto Render's 512 MB free tier?**  
  *A: Pre-clipped the 13+ GB raw DEM/NetCDF datasets into 20.6 MB `.npz` regional bundles, replaced `networkx` with `scipy.sparse` CSR matrices, bounded the in-memory region cache with `gc.collect()`, and offloaded heavy map polygon rendering to Leaflet Canvas in the browser.*
