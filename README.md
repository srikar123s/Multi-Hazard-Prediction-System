# TerrainTwin Studio — Adaptive Terrain Graph Multi-Hazard Digital Twin

**Research Prototype** developed for **Vellore Institute of Technology (VIT)** based on **Indian Patent Application No. 202641065384** (*Publication No. IN202641065384 A1*, "Multi-hazard prediction system using adaptive terrain graph" — *pending patent application, not yet a granted patent*).

---

## Key Capabilities
- **Three Study Regions:** Uttarakhand, Western Ghats, and Assam (strictly bounded, UTM-projected SRTM DEMs + precomputed `pysheds` flow accumulation).
- **Three Separated Operating Modes:**
  - **Live Monitoring:** Real-time Open-Meteo 3×3 spatial weather-model analysis (past 5 days) + 48h forecast + `soil_moisture_0_to_7cm` + `temperature_2m` with strict provenance & freshness indicators (`Fresh` / `Cached` / `API Error`).
  - **Historical Replay:** Archived CHIRPS v2.0 daily rainfall (**Supported Archive: August 1–30, 2018**) with selectable date ranges and 2,840 India historical disaster records (`data/finalss_india_flood_landslide.csv`).
  - **What-If Scenario Lab:** Independent execution of Normal, Heavy, Extreme, and Custom rainfall scenarios with area-weighted (`km²`) and adaptive-mesh comparisons.
- **Hybrid Physics + XGBoost Engine:** Combines the directed terrain graph physics engine (`70%`) with the calibrated `CalibratedClassifierCV` / XGBoost model (`30%`, `ml_models/ml_risk_model.pkl`).
- **Simple View & Technical View:** Accessible plain-language explanations by default (`How Water Flows`, `Ground Wetness History`, `Smart Terrain Detail`), with a 1-click toggle to `Technical View`.

---

## Installation & Running Locally

### Prerequisites
- Python 3.10+ (`pip install -r requirements.txt`)
- Node.js 18+ (`cd frontend && npm install && npm run build`)

### 1. Start Unified Backend & Frontend (Port 8345)
```powershell
venv\Scripts\python.exe server.py
```
Open `http://localhost:8345` in your browser.

### 2. Development Mode (Vite Hot-Reload + FastAPI)
```powershell
# Terminal 1
venv\Scripts\python.exe server.py

# Terminal 2
cd frontend
npm run dev
```
Open `http://localhost:5173` (proxies `/api` and `/outputs` to `localhost:8345`).

### 3. CLI Simulation & Automated Verification
```powershell
# Run CLI simulation directly
venv\Scripts\python.exe main.py --region uttarakhand --mode historical --skip_plots 1

# Run unit & API test suite
venv\Scripts\python.exe -c "import tests.test_digital_twin as t; [getattr(t, n)() for n in sorted(dir(t)) if n.startswith('test_')]"

# Run deep computational evidence suite
$env:PYTHONPATH="."; venv\Scripts\python.exe tests/run_deep_evidence.py
```

---

## Data Sources, Equations & Known Limitations
- **Elevation:** SRTM-derived regional GeoTIFFs (`data/3dem/`, `data/dem/`).
- **Historical Rainfall:** CHIRPS v2.0 (`data/rainfall/chirps-v2.0.2018.days_p05.nc`, Aug 1–30, 2018).
- **Live Weather:** Open-Meteo Forecast API (`api.open-meteo.com`, gridded weather-model sampling points, not physical IoT gauges).
- **Equations:**
  - Rainfall Memory: `M(t) = 0.72 * M(t - 1) + R(t)`
  - Downhill Graph Flow: `F_ij = k_i * (e_i - e_j)` via sparse CSR matrix `W`
  - Flood Index: `F(t) = 0.45 * F(t - 1) + 0.38 * M(t) * (1 + 0.18 * log1p(flow_acc)) / (1 + 0.06 * slope) * river_boost + 0.28 * (W^T @ F(t - 1))`
  - Soil Saturation: `S(t) = 0.6 * M(t) + 0.4 * F(t)`
  - Landslide Stress: `L(t) = S(t) * (slope / 12.0) * concavity_boost / terrain_resistance`
  - Hybrid Score: `0.70 * Physics_Prob + 0.30 * (XGBoost_Score * Moisture_Gate)`
- **Research Disclaimer:** This application is a university research prototype and is not a certified operational disaster early-warning system.
