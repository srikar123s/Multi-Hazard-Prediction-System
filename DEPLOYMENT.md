# TerrainTwin Studio — Cloud Deployment Guide (GitHub + Render + Vercel)

This guide deploys **TerrainTwin Studio** using:
- **GitHub (Private Repository)** — Source code + compact pre-clipped terrain/rainfall caches (~21.6 MB total)
- **Render (Web Service)** — FastAPI + Python physics/XGBoost backend (`server:app`)
- **Vercel (Static Site)** — React + Vite frontend (`frontend/`)

---

## 1. Repository & Dataset Footprint Summary

Raw DEM GeoTIFFs and global CHIRPS NetCDFs exceed **13 GB** (and >100 MB per file, exceeding GitHub's 100 MB limit). `.gitignore` excludes all raw `.tif`, `.npy`, and `.nc` files and keeps only the compact, pre-clipped runtime files:

| Artifact | Size | Tracked in Git? |
| :--- | :--- | :--- |
| `outputs/uttarakhand_fast_raster_v2.npz` & `_chirps_cache_v2.npz` | 4.83 MB + 0.44 MB | Yes |
| `outputs/assam_fast_raster_v2.npz` & `_chirps_cache_v2.npz` | 6.62 MB + 1.02 MB | Yes |
| `outputs/western_ghats_fast_raster_v2.npz` & `_chirps_cache_v2.npz` | 5.32 MB + 1.23 MB | Yes |
| `ml_models/ml_risk_model.pkl` | 1.04 MB | Yes |
| `data/finalss_india_flood_landslide.csv` | 0.11 MB | Yes |
| **Total Runtime Data** | **~20.6 MB** | **All files < 7 MB** |

### Measured Backend Memory vs. Render Free Tier (`512 MB RAM`, `0.1 CPU`)
- **Startup RSS:** `126.2 MB`
- **Single-region simulation RSS:** `312.8 MB`
- **All 3 regions simulated RSS / Peak:** `391.0 MB` / `439.8 MB`
- **Fit:** Fits within Render's `512 MB` free-tier RAM. Note that Render free-tier spins down after 15 minutes of inactivity (~30–50s cold wake) and uses ephemeral disk unless a paid Render Disk is attached.

---

## 2. Step 1 — Push to a Private GitHub Repository

1. Create a **new Private repository** on GitHub (e.g., `terraintwin-studio`). **Do not** initialize with a README or `.gitignore`.
2. In your project folder (`c:\Users\srikar\Downloads\all projects\digitaltwins`), run:
   ```powershell
   git add .
   git status
   git commit -m "Prepare TerrainTwin Studio for Render and Vercel deployment"
   git branch -M main
   git remote add origin https://github.com/<YOUR_USERNAME>/terraintwin-studio.git
   git push -u origin main
   ```

---

## 3. Step 2 — Deploy FastAPI Backend on Render

1. Log in to **Render** (`https://dashboard.render.com`) → click **New +** → **Web Service**.
2. Connect your **private GitHub repository** (`terraintwin-studio`).
3. Configure these exact settings:
   - **Name:** `terraintwin-studio-api`
   - **Root Directory:** *(leave blank / repo root)*
   - **Runtime:** `Python 3`
   - **Build Command:** `pip install --no-cache-dir -r requirements.txt`
   - **Start Command:** `uvicorn server:app --host 0.0.0.0 --port $PORT`
   - **Instance Type:** `Free`
   - **Health Check Path:** `/api/health`
4. Add **Environment Variables** under **Advanced**:
   - `PYTHON_VERSION` = `3.10.11`
   - `ALLOWED_ORIGINS` = `http://localhost:5173` *(you will add your Vercel URL here in Step 4)*
   - `ALLOWED_ORIGIN_REGEX` = `https://.*\.vercel\.app`
   - `STATE_STORE_DIR` = `outputs/state`
5. Click **Create Web Service**. Once live, copy your Render URL (e.g., `https://terraintwin-studio-api.onrender.com`) and verify `https://<your-render-url>/api/health` returns `{"status": "ok", ...}`.

---

## 4. Step 3 — Deploy React Vite Frontend on Vercel

1. Log in to **Vercel** (`https://vercel.com`) → **Add New…** → **Project**.
2. Import your **private GitHub repository** (`terraintwin-studio`).
3. Configure these exact build settings:
   - **Framework Preset:** `Vite`
   - **Root Directory:** `frontend` *(click **Edit** and select `frontend`)*
   - **Build Command:** `npm run build`
   - **Output Directory:** `dist`
4. Expand **Environment Variables** and add:
   - `VITE_API_BASE_URL` = `https://terraintwin-studio-api.onrender.com` *(your exact Render URL from Step 2, with NO trailing slash)*
5. Click **Deploy**.
6. Once deployed, copy your Vercel URL (e.g., `https://terraintwin-studio.vercel.app`), go back to **Render → Environment Variables**, and update:
   - `ALLOWED_ORIGINS` = `https://terraintwin-studio.vercel.app,http://localhost:5173`
   *(Render will automatically redeploy with the locked CORS origin.)*

---

## 5. Post-Deployment Verification Checklist
1. Open `https://<your-vercel-url>` and wait ~30s if Render is waking from free-tier sleep.
2. Confirm **Live Data: Fresh** appears in the header (Open-Meteo works directly over HTTPS from Render's Linux environment).
3. Switch between **Uttarakhand**, **Western Ghats**, and **Assam** and confirm 2D maps and 3D DEM terrain match each region.
4. Open **Research & Validation** and confirm **Hybrid Physics + XGBoost** is active.
