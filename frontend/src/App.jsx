import { useEffect, useMemo, useRef, useState } from 'react';
import L from 'leaflet';
import {
  MapContainer,
  TileLayer,
  CircleMarker,
  Popup,
  useMap,
} from 'react-leaflet';
import createPlotlyComponent from 'react-plotly.js/factory';
import Plotly from 'plotly.js-dist-min';
import {
  Activity,
  AlertTriangle,
  BarChart3,
  CheckCircle2,
  CloudRain,
  Compass,
  Droplets,
  GitBranch,
  Layers,
  Map as MapIcon,
  Mountain,
  Play,
  RefreshCw,
  Sliders,
  Zap,
} from 'lucide-react';
import './App.css';
import ThreeDValleySimulation from './ThreeDValleySimulation';

const Plot = createPlotlyComponent(Plotly);

const REGIONS = [
  { id: 'uttarakhand', name: 'Uttarakhand', center: [30.05, 79.2], zoom: 8 },
  { id: 'western_ghats', name: 'Western Ghats', center: [14.0, 75.8], zoom: 7 },
  { id: 'assam', name: 'Assam', center: [26.3, 92.8], zoom: 7 },
];

const MODES = [
  { id: 'historical', name: 'Historical', desc: 'CHIRPS Aug 2018 Monsoon' },
  { id: 'live', name: 'Live', desc: 'Open-Meteo 48h Spatial Forecast' },
  { id: 'dynamic', name: 'Dynamic', desc: 'Interactive Digital Twin Input' },
];

const LAYERS = [
  { id: 'probability', name: 'Hazard Probability (608)', color: '#ef4444' },
  { id: 'flood', name: 'Flood Risk Map (602)', color: '#3b82f6' },
  { id: 'landslide', name: 'Landslide Stress (604)', color: '#f97316' },
  { id: 'risk', name: 'Composite Hazard (606)', color: '#a855f7' },
  { id: 'normal_prob', name: 'Scenario: Normal (702)', color: '#22c55e' },
  { id: 'heavy_prob', name: 'Scenario: Heavy (704)', color: '#eab308' },
  { id: 'extreme_prob', name: 'Scenario: Extreme (706)', color: '#dc2626' },
  { id: 'diff_extreme', name: 'Difference (Extreme − Normal)', color: '#38bdf8' },
];

function getSeverityColor(val, layerId) {
  if (layerId === 'diff_extreme') {
    const t = Math.max(0, Math.min(1, (val ?? 0) / 0.6));
    if (t < 0.25) return '#1e3a8a';
    if (t < 0.5) return '#0284c7';
    if (t < 0.75) return '#f59e0b';
    return '#ef4444';
  }

  const v = Math.max(0, Math.min(1, Number(val) || 0));
  if (layerId === 'flood') {
    if (v < 0.2) return '#0f2942';
    if (v < 0.45) return '#1d4ed8';
    if (v < 0.7) return '#06b6d4';
    return '#67e8f9';
  }
  if (layerId === 'landslide') {
    if (v < 0.2) return '#27272a';
    if (v < 0.45) return '#c2410c';
    if (v < 0.7) return '#f97316';
    return '#fde047';
  }
  // Standard Patent Severity Legend (610): Green -> Yellow -> Orange -> Red
  if (v < 0.25) return '#22c55e';
  if (v < 0.50) return '#eab308';
  if (v < 0.75) return '#f97316';
  return '#ef4444';
}

const BASEMAPS = [
  {
    id: 'dark_osm',
    name: 'Dark Map',
    url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    attribution: '&copy; OpenStreetMap contributors',
    className: 'dark-osm-tiles',
  },
  {
    id: 'satellite',
    name: 'Satellite',
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    attribution: '&copy; Esri World Imagery',
    className: '',
  },
  {
    id: 'topo',
    name: 'Terrain',
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}',
    attribution: '&copy; Esri World Topo',
    className: '',
  },
];

function MapResizeAndViewport({ region }) {
  const map = useMap();

  useEffect(() => {
    const container = map.getContainer();
    const ro = new ResizeObserver(() => {
      map.invalidateSize({ animate: false });
    });
    ro.observe(container);
    return () => ro.disconnect();
  }, [map]);

  useEffect(() => {
    const target = REGIONS.find((r) => r.id === region);
    if (target) {
      map.setView(target.center, target.zoom, { animate: true });
    }
  }, [region, map]);

  return null;
}

function HazardGeoJsonLayer({
  data,
  activeLayer,
  showAdaptiveMesh,
  onSelectCell,
  regionKey,
}) {
  const map = useMap();
  const layerRef = useRef(null);
  const canvasRef = useRef(null);
  const lastFittedKey = useRef('');

  useEffect(() => {
    if (!canvasRef.current) {
      canvasRef.current = L.canvas({ padding: 0.5 });
    }

    if (layerRef.current) {
      map.removeLayer(layerRef.current);
      layerRef.current = null;
    }

    if (!data?.features?.length) return;

    // Draw Level 0 first, then refined Level 1 and Level 2 cells cleanly on top
    const sorted = {
      type: 'FeatureCollection',
      features: [...data.features].sort(
        (a, b) => (a.properties?.level ?? 0) - (b.properties?.level ?? 0)
      ),
    };

    const geoLayer = L.geoJSON(sorted, {
      renderer: canvasRef.current,
      style: (feature) => {
        const props = feature.properties || {};
        const val = props[activeLayer] ?? props.probability ?? 0;
        const level = props.level ?? 0;
        const isRefined = showAdaptiveMesh && level > 0;
        return {
          fillColor: getSeverityColor(val, activeLayer),
          fillOpacity:
            activeLayer === 'diff_extreme'
              ? 0.76
              : 0.65 + Math.min(0.28, (val || 0) * 0.28),
          color: isRefined
            ? level >= 2
              ? '#f8fafc'
              : '#38bdf8'
            : 'rgba(15,23,42,0.28)',
          weight: isRefined ? (level >= 2 ? 1.2 : 0.85) : 0.35,
        };
      },
      onEachFeature: (feature, layer) => {
        layer.on('click', () => {
          onSelectCell(feature.properties);
        });
      },
    });

    geoLayer.addTo(map);
    layerRef.current = geoLayer;
    map.invalidateSize({ animate: false });

    if (lastFittedKey.current !== regionKey) {
      const bounds = geoLayer.getBounds();
      if (bounds.isValid()) {
        map.fitBounds(bounds, { padding: [24, 24], maxZoom: 9 });
        lastFittedKey.current = regionKey;
      }
    }

    return () => {
      if (layerRef.current) {
        map.removeLayer(layerRef.current);
        layerRef.current = null;
      }
    };
  }, [map, data, activeLayer, showAdaptiveMesh, onSelectCell, regionKey]);

  return null;
}

export default function App() {
  const [region, setRegion] = useState('uttarakhand');
  const [mode, setMode] = useState('historical');
  const [activeTab, setActiveTab] = useState('map');
  const [activeLayer, setActiveLayer] = useState('probability');
  const [basemap, setBasemap] = useState('dark_osm');

  // Dynamic Digital Twin Controls
  const [rainInput, setRainInput] = useState(140);
  const [durationDays, setDurationDays] = useState(7);
  const [initialSat, setInitialSat] = useState(0.15);
  const [refineThresh, setRefineThresh] = useState(0.48);

  // Overlays & filters
  const [minProbCutoff, setMinProbCutoff] = useState(0.0);
  const [showAdaptiveMesh, setShowAdaptiveMesh] = useState(true);
  const [showHistoricalEvents, setShowHistoricalEvents] = useState(false);

  // Simulation Data State
  const [loading, setLoading] = useState(false);
  const [progress, setProgress] = useState({ progress: 0, status: 'Ready' });
  const [error, setError] = useState('');
  const [geoData, setGeoData] = useState(null);
  const [stats, setStats] = useState(null);
  const [surface3d, setSurface3d] = useState(null);
  const [plots, setPlots] = useState(null);
  const [events, setEvents] = useState([]);
  const [selectedCell, setSelectedCell] = useState(null);
  const [plotsLoading, setPlotsLoading] = useState(false);

  const pollTimer = useRef(null);

  const stopPolling = () => {
    if (pollTimer.current) {
      clearInterval(pollTimer.current);
      pollTimer.current = null;
    }
  };

  const runSimulation = async (overrideRegion = region, overrideMode = mode) => {
    setLoading(true);
    setError('');
    setSelectedCell(null);
    setProgress({ progress: 8, status: 'Initializing Digital Twin engine...' });

    stopPolling();
    pollTimer.current = setInterval(async () => {
      try {
        const res = await fetch('/api/progress');
        if (res.ok) {
          const p = await res.json();
          setProgress(p);
        }
      } catch {
        // ignore transient poll errors
      }
    }, 250);

    try {
      const resp = await fetch('/api/simulate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          region: overrideRegion,
          mode: overrideMode,
          rainfall: rainInput,
          duration_days: durationDays,
          initial_saturation: initialSat,
          refine_threshold: refineThresh,
          max_depth: 2,
          generate_plots: false,
        }),
      });

      if (!resp.ok) {
        const errBody = await resp.json().catch(() => ({}));
        throw new Error(errBody.detail || `Server error ${resp.status}`);
      }

      const data = await resp.json();
      setGeoData(data.inline_geojson);
      setStats(data.stats);
      setSurface3d(data.surface3d);
      setPlots(data.plots || null);
      setProgress({
        progress: 100,
        status: data.cacheHit
          ? `Loaded from cache in <0.1s`
          : `Completed in ${(data.stats.executionMs / 1000).toFixed(2)}s`,
      });
    } catch (err) {
      setError(err.message || 'Simulation failed');
    } finally {
      stopPolling();
      setLoading(false);
    }
  };

  const handleGeneratePlots = async () => {
    setPlotsLoading(true);
    try {
      const resp = await fetch('/api/generate-plots', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          region,
          mode,
          rainfall: rainInput,
          duration_days: durationDays,
          initial_saturation: initialSat,
          refine_threshold: refineThresh,
          generate_plots: true,
          force_refresh: true,
        }),
      });
      if (resp.ok) {
        const data = await resp.json();
        setPlots(data.plots || []);
      }
    } finally {
      setPlotsLoading(false);
    }
  };

  // Load historical disaster events when toggled or region changes
  useEffect(() => {
    if (!showHistoricalEvents) return;
    fetch(`/api/events/${region}`)
      .then((r) => (r.ok ? r.json() : { events: [] }))
      .then((d) => setEvents(d.events || []))
      .catch(() => setEvents([]));
  }, [region, showHistoricalEvents]);

  // Auto-run on initial mount
  useEffect(() => {
    runSimulation('uttarakhand', 'historical');
    return () => stopPolling();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const filteredGeoJson = useMemo(() => {
    if (!geoData?.features) return null;
    if (minProbCutoff <= 0) return geoData;
    return {
      ...geoData,
      features: geoData.features.filter(
        (f) => (f.properties?.probability ?? 0) >= minProbCutoff
      ),
    };
  }, [geoData, minProbCutoff]);

  const activeRegionObj = REGIONS.find((r) => r.id === region) || REGIONS[0];
  const activeLayerMeta = LAYERS.find((l) => l.id === activeLayer) || LAYERS[0];
  const activeBasemap = BASEMAPS.find((b) => b.id === basemap) || BASEMAPS[0];

  return (
    <div className="twin-shell">
      {/* LEFT COMMAND SIDEBAR */}
      <aside className="twin-sidebar">
        <div className="brand-header">
          <div className="brand-badge">
            <GitBranch size={20} />
          </div>
          <div>
            <h1 className="brand-title">TerrainGraph Digital Twin</h1>
            <p className="brand-sub">Patent IN202641065384 A1 · Adaptive Engine</p>
          </div>
        </div>

        {/* Region Selection */}
        <div className="control-section">
          <div className="section-label">
            <span>Terrain Region</span>
            <Compass size={13} />
          </div>
          <div className="pill-group">
            {REGIONS.map((r) => (
              <button
                key={r.id}
                className={`pill-btn ${region === r.id ? 'active' : ''}`}
                onClick={() => {
                  setRegion(r.id);
                  runSimulation(r.id, mode);
                }}
              >
                {r.name}
              </button>
            ))}
          </div>
        </div>

        {/* Data Acquisition Mode */}
        <div className="control-section">
          <div className="section-label">
            <span>Data Acquisition (106)</span>
            <CloudRain size={13} />
          </div>
          <div className="pill-group">
            {MODES.map((m) => (
              <button
                key={m.id}
                className={`pill-btn ${mode === m.id ? 'active' : ''}`}
                onClick={() => {
                  setMode(m.id);
                  runSimulation(region, m.id);
                }}
                title={m.desc}
              >
                {m.name}
              </button>
            ))}
          </div>
          <div style={{ fontSize: '0.73rem', color: '#94a3b8' }}>
            {MODES.find((m) => m.id === mode)?.desc}
          </div>

          {mode === 'dynamic' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 4 }}>
              <div className="slider-field">
                <div className="slider-head">
                  <span>Rainfall Intensity</span>
                  <strong>{rainInput} mm/day</strong>
                </div>
                <input
                  type="range"
                  min="0"
                  max="400"
                  step="5"
                  value={rainInput}
                  onChange={(e) => setRainInput(Number(e.target.value))}
                />
              </div>

              <div className="slider-field">
                <div className="slider-head">
                  <span>Event Duration</span>
                  <strong>{durationDays} days</strong>
                </div>
                <input
                  type="range"
                  min="1"
                  max="21"
                  step="1"
                  value={durationDays}
                  onChange={(e) => setDurationDays(Number(e.target.value))}
                />
              </div>

              <div className="slider-field">
                <div className="slider-head">
                  <span>Antecedent Soil Moisture</span>
                  <strong>{Math.round(initialSat * 100)}%</strong>
                </div>
                <input
                  type="range"
                  min="0"
                  max="0.8"
                  step="0.05"
                  value={initialSat}
                  onChange={(e) => setInitialSat(Number(e.target.value))}
                />
              </div>
            </div>
          )}

          <div className="slider-field">
            <div className="slider-head">
              <span>Adaptive Refinement Threshold (Tₕ)</span>
              <strong>{refineThresh.toFixed(2)}</strong>
            </div>
            <input
              type="range"
              min="0.25"
              max="0.75"
              step="0.02"
              value={refineThresh}
              onChange={(e) => setRefineThresh(Number(e.target.value))}
            />
          </div>
        </div>

        {/* Execute CTA + Live Progress */}
        <button className="run-btn" onClick={() => runSimulation(region, mode)} disabled={loading}>
          {loading ? <RefreshCw size={16} className="spin" /> : <Play size={16} />}
          {loading ? 'Simulating Digital Twin...' : 'Run Digital Twin'}
        </button>

        {(loading || progress.progress > 0) && (
          <div className="progress-box">
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.73rem' }}>
              <span style={{ color: '#cbd5e1' }}>{progress.status}</span>
              <span className="mono" style={{ color: '#38bdf8' }}>{progress.progress}%</span>
            </div>
            <div className="progress-bar-track">
              <div className="progress-bar-fill" style={{ width: `${progress.progress}%` }} />
            </div>
          </div>
        )}

        {error && (
          <div
            style={{
              background: 'rgba(239,68,68,0.14)',
              border: '1px solid rgba(239,68,68,0.4)',
              borderRadius: 8,
              padding: '8px 10px',
              fontSize: '0.76rem',
              color: '#fecaca',
            }}
          >
            {error}
          </div>
        )}

        {/* Hazard Map Layers */}
        <div className="control-section">
          <div className="section-label">
            <span>Output Map Layer (114)</span>
            <Layers size={13} />
          </div>
          <div className="layer-list">
            {LAYERS.map((l) => (
              <button
                key={l.id}
                className={`layer-item ${activeLayer === l.id ? 'active' : ''}`}
                onClick={() => setActiveLayer(l.id)}
              >
                <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span className="layer-dot" style={{ background: l.color }} />
                  {l.name}
                </span>
              </button>
            ))}
          </div>
        </div>

        {/* Spatial Filters & Overlays */}
        <div className="control-section">
          <div className="section-label">
            <span>Mesh & Filters</span>
            <Sliders size={13} />
          </div>
          <div className="slider-field">
            <div className="slider-head">
              <span>Min Probability Filter</span>
              <strong>{minProbCutoff.toFixed(2)}</strong>
            </div>
            <input
              type="range"
              min="0"
              max="0.75"
              step="0.05"
              value={minProbCutoff}
              onChange={(e) => setMinProbCutoff(Number(e.target.value))}
            />
          </div>
          <label className="toggle-row">
            <span>Highlight Adaptive Mesh (L1/L2)</span>
            <input
              type="checkbox"
              checked={showAdaptiveMesh}
              onChange={(e) => setShowAdaptiveMesh(e.target.checked)}
            />
          </label>
          <label className="toggle-row">
            <span>Overlay Historical Disasters</span>
            <input
              type="checkbox"
              checked={showHistoricalEvents}
              onChange={(e) => setShowHistoricalEvents(e.target.checked)}
            />
          </label>
        </div>
      </aside>

      {/* MAIN DIGITAL TWIN WORKSPACE */}
      <main className="twin-main">
        <header className="topbar">
          <div className="tab-strip">
            <button
              className={`tab-btn ${activeTab === 'map' ? 'active' : ''}`}
              onClick={() => setActiveTab('map')}
            >
              <MapIcon size={15} /> Multi-Hazard GIS
            </button>
            <button
              className={`tab-btn ${activeTab === 'scenarios' ? 'active' : ''}`}
              onClick={() => setActiveTab('scenarios')}
            >
              <CloudRain size={15} /> Scenario Lab (Fig. 7)
            </button>
            <button
              className={`tab-btn ${activeTab === '3d' ? 'active' : ''}`}
              onClick={() => setActiveTab('3d')}
            >
              <Mountain size={15} /> 3D DEM Twin
            </button>
            <button
              className={`tab-btn ${activeTab === 'analytics' ? 'active' : ''}`}
              onClick={() => setActiveTab('analytics')}
            >
              <BarChart3 size={15} /> Distributions & Telemetry
            </button>
          </div>

          <div className="status-badges">
            {stats && (
              <span className="speed-badge">
                <Zap size={13} />
                {(stats.executionMs / 1000).toFixed(2)}s · {stats.grid?.graphNodes?.toLocaleString()} nodes
              </span>
            )}
          </div>
        </header>

        {/* Early Warning Banner */}
        {stats?.earlyWarning?.triggered && (
          <div className="alert-banner">
            <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <AlertTriangle size={15} />
              <strong>EARLY WARNING ALERT:</strong>{' '}
              {stats.earlyWarning.extremeCells.toLocaleString()} extreme-risk spatial units (P ≥ 0.75) and{' '}
              {stats.earlyWarning.highPlusExtremeCells.toLocaleString()} total elevated-risk units detected in{' '}
              {stats.regionName} (Peak P = {stats.earlyWarning.peakProbability.toFixed(3)}).
            </span>
            <span className="mono" style={{ fontSize: '0.73rem' }}>
              Source: {stats.rainfall?.source}
            </span>
          </div>
        )}

        {/* KPI Strip */}
        {stats && (
          <section className="kpi-strip">
            <div className="kpi-card">
              <div className="kpi-title">Execution Time</div>
              <div className="kpi-value mono" style={{ color: '#4ade80' }}>
                {(stats.executionMs / 1000).toFixed(2)}s
              </div>
              <div className="kpi-sub">
                Graph+Sim: {(stats.timings.graph_ms + stats.timings.simulation_ms + stats.timings.refinement_ms).toFixed(0)} ms
              </div>
            </div>
            <div className="kpi-card">
              <div className="kpi-title">Adaptive Spatial Units</div>
              <div className="kpi-value mono">
                {stats.grid.baseCells.toLocaleString()} → {stats.grid.refinedCells.toLocaleString()}
              </div>
              <div className="kpi-sub mono">
                {Object.entries(stats.grid.refinement.level_breakdown)
                  .map(([k, v]) => `${k}:${v}`)
                  .join(' · ')}
              </div>
            </div>
            <div className="kpi-card">
              <div className="kpi-title">Directed Terrain Graph G</div>
              <div className="kpi-value mono">
                {stats.grid.graphEdges.toLocaleString()} edges
              </div>
              <div className="kpi-sub">
                Mean out-degree: {stats.grid.meanOutDegree} · CSR Sparse
              </div>
            </div>
            <div className="kpi-card">
              <div className="kpi-title">Peak Flood / Landslide</div>
              <div className="kpi-value mono">
                {stats.floodRange.max.toFixed(2)} / {stats.stressRange.max.toFixed(2)}
              </div>
              <div className="kpi-sub">
                Composite max: {stats.riskRange.max.toFixed(3)}
              </div>
            </div>
            <div className="kpi-card">
              <div className="kpi-title">Risk Breakdown (L/M/H/E)</div>
              <div className="kpi-value mono" style={{ fontSize: '0.92rem' }}>
                {stats.overallProbability.low}/{stats.overallProbability.medium}/
                <span style={{ color: '#fb923c' }}>{stats.overallProbability.high}</span>/
                <span style={{ color: '#f87171' }}>{stats.overallProbability.extreme}</span>
              </div>
              <div className="kpi-sub">
                θ = {stats.theta} · {stats.rainfall.steps} steps
              </div>
            </div>
          </section>
        )}

        {/* Active Tab Viewport */}
        <div className="workspace-body">
          {activeTab === 'map' && (
            <div className="map-viewport">
              <MapContainer
                center={activeRegionObj.center}
                zoom={activeRegionObj.zoom}
                preferCanvas={true}
                zoomControl={true}
              >
                <MapResizeAndViewport region={region} />
                <TileLayer
                  key={activeBasemap.id}
                  attribution={activeBasemap.attribution}
                  url={activeBasemap.url}
                  className={activeBasemap.className}
                />
                {filteredGeoJson && (
                  <HazardGeoJsonLayer
                    data={filteredGeoJson}
                    activeLayer={activeLayer}
                    showAdaptiveMesh={showAdaptiveMesh}
                    onSelectCell={setSelectedCell}
                    regionKey={`${region}-${mode}-${stats?.executionMs}`}
                  />
                )}
                {showHistoricalEvents &&
                  events.map((ev, idx) => (
                    <CircleMarker
                      key={`${ev.lat}-${ev.lon}-${idx}`}
                      center={[ev.lat, ev.lon]}
                      radius={5}
                      pathOptions={{
                        color: '#ffffff',
                        weight: 1.2,
                        fillColor: ev.type.includes('landslide') ? '#f97316' : '#38bdf8',
                        fillOpacity: 0.9,
                      }}
                    >
                      <Popup>
                        <div style={{ color: '#0f172a', fontSize: '0.8rem' }}>
                          <strong>{ev.location}</strong> ({ev.year})<br />
                          Event: {ev.type}
                        </div>
                      </Popup>
                    </CircleMarker>
                  ))}
              </MapContainer>

              {/* Floating Basemap Switcher */}
              <div
                style={{
                  position: 'absolute',
                  top: 14,
                  left: 56,
                  zIndex: 900,
                  display: 'flex',
                  gap: 6,
                  background: 'rgba(13, 20, 34, 0.88)',
                  backdropFilter: 'blur(10px)',
                  padding: '5px 7px',
                  borderRadius: 10,
                  border: '1px solid rgba(148, 163, 184, 0.2)',
                }}
              >
                {BASEMAPS.map((b) => (
                  <button
                    key={b.id}
                    className={`pill-btn ${basemap === b.id ? 'active' : ''}`}
                    style={{ padding: '4px 9px', fontSize: '0.72rem' }}
                    onClick={() => setBasemap(b.id)}
                  >
                    {b.name}
                  </button>
                ))}
              </div>

              {/* Floating Patent Severity Legend (610) */}
              <div className="floating-legend">
                <div style={{ fontSize: '0.78rem', fontWeight: 600 }}>
                  {activeLayerMeta.name}
                </div>
                <div
                  className="legend-gradient"
                  style={{
                    background:
                      activeLayer === 'flood'
                        ? 'linear-gradient(90deg, #0f2942, #1d4ed8, #06b6d4, #67e8f9)'
                        : activeLayer === 'landslide'
                        ? 'linear-gradient(90deg, #27272a, #c2410c, #f97316, #fde047)'
                        : activeLayer === 'diff_extreme'
                        ? 'linear-gradient(90deg, #1e3a8a, #0284c7, #f59e0b, #ef4444)'
                        : 'linear-gradient(90deg, #22c55e, #eab308, #f97316, #ef4444)',
                  }}
                />
                <div className="legend-ticks">
                  <span>0.0 Low</span>
                  <span>0.25</span>
                  <span>0.50 High</span>
                  <span>0.75+ Ext</span>
                </div>
                {showAdaptiveMesh && (
                  <div style={{ fontSize: '0.69rem', color: '#94a3b8', marginTop: 6 }}>
                    Cyan border = L1 refined · White border = L2 fine quadtree
                  </div>
                )}
              </div>

              {/* Cell Node Tuple Inspector */}
              {selectedCell && (
                <div className="cell-inspector">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <div>
                      <div style={{ fontSize: '0.84rem', fontWeight: 700 }}>
                        Node #{selectedCell.cell_id} (Level {selectedCell.level})
                      </div>
                      <div style={{ fontSize: '0.7rem', color: '#94a3b8' }}>
                        Resolution: {selectedCell.res_m} m × {selectedCell.res_m} m
                      </div>
                    </div>
                    <button
                      onClick={() => setSelectedCell(null)}
                      style={{
                        background: 'transparent',
                        border: 'none',
                        color: '#94a3b8',
                        cursor: 'pointer',
                        fontSize: '1rem',
                      }}
                    >
                      ✕
                    </button>
                  </div>

                  <div className="inspector-grid">
                    <div className="inspector-metric">
                      <span>Elevation (eᵢ)</span>
                      <strong>{selectedCell.elev} m</strong>
                    </div>
                    <div className="inspector-metric">
                      <span>Slope (sᵢ)</span>
                      <strong>{selectedCell.slope}°</strong>
                    </div>
                    <div className="inspector-metric">
                      <span>Rain Memory (Mᵢ)</span>
                      <strong>{selectedCell.memory}</strong>
                    </div>
                    <div className="inspector-metric">
                      <span>Resistance (Rₜₑᵣᵣ)</span>
                      <strong>{selectedCell.resistance}</strong>
                    </div>
                    <div className="inspector-metric">
                      <span>Flood Prob</span>
                      <strong style={{ color: '#60a5fa' }}>{selectedCell.flood}</strong>
                    </div>
                    <div className="inspector-metric">
                      <span>Landslide Stress</span>
                      <strong style={{ color: '#fb923c' }}>{selectedCell.landslide}</strong>
                    </div>
                    <div className="inspector-metric">
                      <span>Hazard Probability</span>
                      <strong style={{ color: '#f87171' }}>{selectedCell.probability}</strong>
                    </div>
                    <div className="inspector-metric">
                      <span>Risk Class</span>
                      <strong style={{ textTransform: 'uppercase' }}>{selectedCell.risk_level}</strong>
                    </div>
                  </div>
                  <div style={{ marginTop: 9, fontSize: '0.72rem', color: '#94a3b8' }}>
                    Scenarios → Normal: <span className="mono">{selectedCell.normal_prob}</span> · Heavy:{' '}
                    <span className="mono">{selectedCell.heavy_prob}</span> · Extreme:{' '}
                    <span className="mono">{selectedCell.extreme_prob}</span>
                  </div>
                </div>
              )}
            </div>
          )}

          {activeTab === 'scenarios' && stats?.scenarios && (
            <div className="scroll-pane">
              <div className="scenario-grid">
                {[
                  { key: 'normal', title: 'Normal Rainfall (702)', accent: '#22c55e' },
                  { key: 'heavy', title: 'Heavy Rainfall (704)', accent: '#eab308' },
                  { key: 'extreme', title: 'Extreme Monsoon (706)', accent: '#ef4444' },
                ].map((sc) => {
                  const data = stats.scenarios[sc.key];
                  return (
                    <div key={sc.key} className="scenario-card">
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <strong style={{ fontSize: '0.9rem' }}>{sc.title}</strong>
                        <span
                          className="mono"
                          style={{
                            color: sc.accent,
                            fontSize: '0.82rem',
                            fontWeight: 700,
                          }}
                        >
                          Mean P: {data.meanProb.toFixed(3)}
                        </span>
                      </div>
                      <div style={{ marginTop: 10, fontSize: '0.77rem', color: '#94a3b8' }}>
                        P95 Prob: <span className="mono">{data.p95Prob.toFixed(3)}</span> · Max:{' '}
                        <span className="mono">{data.maxProb.toFixed(3)}</span>
                      </div>
                      <div style={{ marginTop: 6, fontSize: '0.77rem', color: '#cbd5e1' }}>
                        Dynamic Mesh: <span className="mono">{data.totalCells.toLocaleString()}</span> units (
                        {Object.entries(data.levels)
                          .map(([k, v]) => `${k}:${v}`)
                          .join(', ')}
                        )
                      </div>
                      <div style={{ marginTop: 10, display: 'flex', gap: 6, fontSize: '0.72rem' }} className="mono">
                        <span>Low: {data.riskCounts.low}</span>
                        <span>Med: {data.riskCounts.medium}</span>
                        <span style={{ color: '#fb923c' }}>High: {data.riskCounts.high}</span>
                        <span style={{ color: '#f87171' }}>Ext: {data.riskCounts.extreme}</span>
                      </div>
                      <button
                        className="pill-btn"
                        style={{ marginTop: 12, width: '100%' }}
                        onClick={() => {
                          setActiveLayer(`${sc.key}_prob`);
                          setActiveTab('map');
                        }}
                      >
                        Inspect on GIS Map
                      </button>
                    </div>
                  );
                })}
              </div>

              <div className="chart-grid-2">
                <div className="chart-card">
                  <h3>Scenario Risk Escalation (High & Extreme Spatial Units)</h3>
                  <Plot
                    data={[
                      {
                        type: 'bar',
                        name: 'High Risk (0.50–0.75)',
                        x: ['Normal', 'Heavy', 'Extreme'],
                        y: [
                          stats.scenarios.normal.riskCounts.high,
                          stats.scenarios.heavy.riskCounts.high,
                          stats.scenarios.extreme.riskCounts.high,
                        ],
                        marker: { color: '#f97316' },
                      },
                      {
                        type: 'bar',
                        name: 'Extreme Risk (≥0.75)',
                        x: ['Normal', 'Heavy', 'Extreme'],
                        y: [
                          stats.scenarios.normal.riskCounts.extreme,
                          stats.scenarios.heavy.riskCounts.extreme,
                          stats.scenarios.extreme.riskCounts.extreme,
                        ],
                        marker: { color: '#ef4444' },
                      },
                    ]}
                    layout={{
                      barmode: 'group',
                      paper_bgcolor: 'transparent',
                      plot_bgcolor: 'transparent',
                      font: { color: '#cbd5e1', size: 11 },
                      margin: { l: 48, r: 16, t: 16, b: 36 },
                      legend: { orientation: 'h', y: -0.2 },
                    }}
                    useResizeHandler
                    style={{ width: '100%', height: 300 }}
                    config={{ displaylogo: false, responsive: true }}
                  />
                </div>

                <div className="chart-card">
                  <h3>Dynamic Adaptive Mesh Refinement Across Scenarios ([0126])</h3>
                  <Plot
                    data={[
                      {
                        type: 'bar',
                        name: 'Level 0 (Coarse)',
                        x: ['Normal', 'Heavy', 'Extreme'],
                        y: [
                          stats.scenarios.normal.levels.L0 || 0,
                          stats.scenarios.heavy.levels.L0 || 0,
                          stats.scenarios.extreme.levels.L0 || 0,
                        ],
                        marker: { color: '#334155' },
                      },
                      {
                        type: 'bar',
                        name: 'Level 1 (Refined)',
                        x: ['Normal', 'Heavy', 'Extreme'],
                        y: [
                          stats.scenarios.normal.levels.L1 || 0,
                          stats.scenarios.heavy.levels.L1 || 0,
                          stats.scenarios.extreme.levels.L1 || 0,
                        ],
                        marker: { color: '#38bdf8' },
                      },
                      {
                        type: 'bar',
                        name: 'Level 2 (Ultra-Fine)',
                        x: ['Normal', 'Heavy', 'Extreme'],
                        y: [
                          stats.scenarios.normal.levels.L2 || 0,
                          stats.scenarios.heavy.levels.L2 || 0,
                          stats.scenarios.extreme.levels.L2 || 0,
                        ],
                        marker: { color: '#f43f5e' },
                      },
                    ]}
                    layout={{
                      barmode: 'stack',
                      paper_bgcolor: 'transparent',
                      plot_bgcolor: 'transparent',
                      font: { color: '#cbd5e1', size: 11 },
                      margin: { l: 48, r: 16, t: 16, b: 36 },
                      legend: { orientation: 'h', y: -0.2 },
                    }}
                    useResizeHandler
                    style={{ width: '100%', height: 300 }}
                    config={{ displaylogo: false, responsive: true }}
                  />
                </div>
              </div>
            </div>
          )}

          {activeTab === '3d' && (
            <ThreeDValleySimulation
              surface3d={surface3d}
              regionName={stats?.regionName || activeRegionObj.name}
              stats={stats}
            />
          )}

          {activeTab === 'analytics' && stats && (
            <div className="scroll-pane">
              <div className="chart-grid-2">
                <div className="chart-card">
                  <h3>Probability Histogram & Cumulative Distribution ([0119])</h3>
                  <Plot
                    data={[
                      {
                        type: 'bar',
                        name: 'Spatial Units',
                        x: stats.distribution.bin_edges.slice(0, -1),
                        y: stats.distribution.counts,
                        marker: { color: '#38bdf8' },
                      },
                      {
                        type: 'scatter',
                        mode: 'lines+markers',
                        name: 'CDF',
                        yaxis: 'y2',
                        x: stats.distribution.bin_edges.slice(0, -1),
                        y: stats.distribution.cdf,
                        line: { color: '#f97316', width: 2.5 },
                      },
                    ]}
                    layout={{
                      paper_bgcolor: 'transparent',
                      plot_bgcolor: 'transparent',
                      font: { color: '#cbd5e1', size: 11 },
                      margin: { l: 48, r: 48, t: 16, b: 36 },
                      xaxis: { title: 'Hazard Probability' },
                      yaxis: { title: 'Cell Count' },
                      yaxis2: { title: 'Cumulative Prob', overlaying: 'y', side: 'right', range: [0, 1] },
                      legend: { orientation: 'h', y: -0.22 },
                    }}
                    useResizeHandler
                    style={{ width: '100%', height: 300 }}
                    config={{ displaylogo: false, responsive: true }}
                  />
                </div>

                <div className="chart-card">
                  <h3>Temporal Digital Twin Evolution (Rainfall → Hazard)</h3>
                  <Plot
                    data={[
                      {
                        type: 'bar',
                        name: 'Mean Rain (mm)',
                        x: stats.timeline.map((t) => `T${t.step}`),
                        y: stats.timeline.map((t) => t.mean_rain_mm),
                        marker: { color: 'rgba(56,189,248,0.45)' },
                      },
                      {
                        type: 'scatter',
                        mode: 'lines+markers',
                        name: 'P95 Hazard Prob',
                        yaxis: 'y2',
                        x: stats.timeline.map((t) => `T${t.step}`),
                        y: stats.timeline.map((t) => t.p95_prob),
                        line: { color: '#ef4444', width: 2.5 },
                      },
                      {
                        type: 'scatter',
                        mode: 'lines',
                        name: 'Mean Hazard Prob',
                        yaxis: 'y2',
                        x: stats.timeline.map((t) => `T${t.step}`),
                        y: stats.timeline.map((t) => t.mean_prob),
                        line: { color: '#eab308', width: 2, dash: 'dot' },
                      },
                    ]}
                    layout={{
                      paper_bgcolor: 'transparent',
                      plot_bgcolor: 'transparent',
                      font: { color: '#cbd5e1', size: 11 },
                      margin: { l: 48, r: 48, t: 16, b: 36 },
                      yaxis: { title: 'Rainfall (mm)' },
                      yaxis2: { title: 'Probability', overlaying: 'y', side: 'right', range: [0, 1] },
                      legend: { orientation: 'h', y: -0.22 },
                    }}
                    useResizeHandler
                    style={{ width: '100%', height: 300 }}
                    config={{ displaylogo: false, responsive: true }}
                  />
                </div>
              </div>

              <div className="chart-grid-2">
                <div className="chart-card">
                  <h3>Module Execution Timings (Sub-Second Pipeline Breakdown)</h3>
                  <Plot
                    data={[
                      {
                        type: 'bar',
                        orientation: 'h',
                        x: [
                          stats.timings.terrain_ms,
                          stats.timings.grid_ms,
                          stats.timings.graph_ms,
                          stats.timings.rainfall_ms,
                          stats.timings.simulation_ms,
                          stats.timings.refinement_ms,
                          stats.timings.scenario_ms,
                          stats.timings.serialize_ms,
                        ],
                        y: [
                          '100 Terrain DEM',
                          '102 Base Grid',
                          '104 Directed Graph',
                          '106 Rainfall Stream',
                          '108/110 Physics Engine',
                          '112 Adaptive Refinement',
                          '700 Scenarios (3×)',
                          '114 GeoJSON & 3D',
                        ],
                        marker: { color: '#38bdf8' },
                      },
                    ]}
                    layout={{
                      paper_bgcolor: 'transparent',
                      plot_bgcolor: 'transparent',
                      font: { color: '#cbd5e1', size: 11 },
                      margin: { l: 150, r: 24, t: 12, b: 36 },
                      xaxis: { title: 'Milliseconds (ms)' },
                    }}
                    useResizeHandler
                    style={{ width: '100%', height: 280 }}
                    config={{ displaylogo: false, responsive: true }}
                  />
                </div>

                <div className="chart-card">
                  <h3>Patent Compliance & Publication Plots</h3>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 7, fontSize: '0.78rem', color: '#cbd5e1' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <CheckCircle2 size={14} color="#4ade80" /> Directed Graph G=(V,E) with CSR sparse downhill flow
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <CheckCircle2 size={14} color="#4ade80" /> Temporal Rainfall Memory State with exponential decay
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <CheckCircle2 size={14} color="#4ade80" /> Dual Flood + Landslide + Soil Saturation + Resistance
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <CheckCircle2 size={14} color="#4ade80" /> Adaptive Quadtree Refinement + Claim 8 Graph Re-evaluation
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <CheckCircle2 size={14} color="#4ade80" /> Per-Scenario Dynamic Refinement (Claim 9)
                    </div>
                  </div>
                  <button
                    className="run-btn"
                    style={{ marginTop: 14 }}
                    onClick={handleGeneratePlots}
                    disabled={plotsLoading}
                  >
                    {plotsLoading ? 'Rendering Static PNGs...' : 'Export Static Publication Plots (PNG)'}
                  </button>
                </div>
              </div>

              {plots && plots.length > 0 && (
                <div className="plots-grid">
                  {plots.map((p) => (
                    <img
                      key={p}
                      src={`${p}?t=${Date.now()}`}
                      alt="Generated patent hazard plot"
                      className="plot-img"
                    />
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </main>
    </div>
  );
}
