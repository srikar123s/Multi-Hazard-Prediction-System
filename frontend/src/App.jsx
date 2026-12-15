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
  AlertTriangle,
  BarChart3,
  CheckCircle2,
  CloudRain,
  GitBranch,
  Layers,
  Map as MapIcon,
  Mountain,
  Play,
  Radio,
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
  { id: 'live', name: 'Live', desc: 'Open-Meteo Past 5d + 48h Forecast' },
  { id: 'dynamic', name: 'Dynamic', desc: 'Interactive Rainfall Twin' },
];

const LAYERS = [
  { id: 'probability', name: 'Hazard Probability (608)', color: '#f43f5e' },
  { id: 'flood', name: 'Flood Risk Map (602)', color: '#38bdf8' },
  { id: 'landslide', name: 'Landslide Stress (604)', color: '#f59e0b' },
  { id: 'risk', name: 'Composite Hazard (606)', color: '#2dd4bf' },
  { id: 'normal_prob', name: 'Scenario: Normal (702)', color: '#10b981' },
  { id: 'heavy_prob', name: 'Scenario: Heavy (704)', color: '#fbbf24' },
  { id: 'extreme_prob', name: 'Scenario: Extreme (706)', color: '#f43f5e' },
  { id: 'diff_extreme', name: 'Difference (Extreme − Normal)', color: '#a78bfa' },
];

const BASEMAPS = [
  {
    id: 'dark_osm',
    name: 'Basalt Map',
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
    name: 'Topographic',
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}',
    attribution: '&copy; Esri World Topo',
    className: '',
  },
];

function getSeverityColor(val, layerId) {
  if (layerId === 'diff_extreme') {
    const t = Math.max(0, Math.min(1, (val ?? 0) / 0.6));
    if (t < 0.25) return '#1e293b';
    if (t < 0.5) return '#0284c7';
    if (t < 0.75) return '#f59e0b';
    return '#f43f5e';
  }

  const v = Math.max(0, Math.min(1, Number(val) || 0));
  if (layerId === 'flood') {
    if (v < 0.2) return '#0f2738';
    if (v < 0.45) return '#0284c7';
    if (v < 0.7) return '#38bdf8';
    return '#2dd4bf';
  }
  if (layerId === 'landslide') {
    if (v < 0.2) return '#1f2937';
    if (v < 0.45) return '#b45309';
    if (v < 0.7) return '#f59e0b';
    return '#fde047';
  }
  // Harmonious cartographic severity scale: Emerald -> Warm Gold -> Terracotta -> Coral
  if (v < 0.25) return '#10b981';
  if (v < 0.50) return '#fbbf24';
  if (v < 0.75) return '#f97316';
  return '#f43f5e';
}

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
              ? 0.74
              : 0.62 + Math.min(0.28, (val || 0) * 0.28),
          color: isRefined
            ? level >= 2
              ? '#f3f4f6'
              : '#2dd4bf'
            : 'rgba(9, 11, 16, 0.25)',
          weight: isRefined ? (level >= 2 ? 1.15 : 0.8) : 0.3,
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

  // Dynamic Digital Twin Inputs
  const [rainInput, setRainInput] = useState(140);
  const [durationDays, setDurationDays] = useState(7);
  const [initialSat, setInitialSat] = useState(0.15);
  const [refineThresh, setRefineThresh] = useState(0.48);

  // Shared Map & 3D Overlays
  const [minProbCutoff, setMinProbCutoff] = useState(0.0);
  const [showAdaptiveMesh, setShowAdaptiveMesh] = useState(true);
  const [showHistoricalEvents, setShowHistoricalEvents] = useState(false);
  const [showLiveStations, setShowLiveStations] = useState(true);

  // Simulation State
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

  const runSimulation = async (
    overrideRegion = region,
    overrideMode = mode,
    overrideRain = rainInput
  ) => {
    setLoading(true);
    setError('');
    setSelectedCell(null);
    setProgress({ progress: 8, status: 'Starting engine...' });

    stopPolling();
    pollTimer.current = setInterval(async () => {
      try {
        const res = await fetch('/api/progress');
        if (res.ok) setProgress(await res.json());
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
          rainfall: overrideRain,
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
          ? 'Loaded from cache'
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

  useEffect(() => {
    if (!showHistoricalEvents) return;
    fetch(`/api/events/${region}`)
      .then((r) => (r.ok ? r.json() : { events: [] }))
      .then((d) => setEvents(d.events || []))
      .catch(() => setEvents([]));
  }, [region, showHistoricalEvents]);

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
  const liveStations = mode === 'live' && showLiveStations ? stats?.rainfall?.stations || [] : [];

  return (
    <div className="app-frame">
      {/* UNIFIED TOP BAR */}
      <header className="unified-header">
        <div className="header-left">
          <div className="brand-mark">
            <div className="brand-icon">
              <GitBranch size={17} />
            </div>
            <div>
              <span className="brand-name">TerraTwin Studio</span>
              <span className="brand-tag">Adaptive Terrain Graph · IN202641065384 A1</span>
            </div>
          </div>

          <div className="header-divider" />

          {/* Region Switcher */}
          <div className="seg-control">
            {REGIONS.map((r) => (
              <button
                key={r.id}
                className={`seg-btn ${region === r.id ? 'active' : ''}`}
                onClick={() => {
                  setRegion(r.id);
                  runSimulation(r.id, mode);
                }}
              >
                {r.name}
              </button>
            ))}
          </div>

          {/* Mode Switcher */}
          <div className="seg-control">
            {MODES.map((m) => (
              <button
                key={m.id}
                className={`seg-btn ${mode === m.id ? 'active' : ''}`}
                title={m.desc}
                onClick={() => {
                  setMode(m.id);
                  runSimulation(region, m.id);
                }}
              >
                {m.name}
              </button>
            ))}
          </div>
        </div>

        <div className="header-right">
          {stats && (
            <>
              <span className="status-pill ok">
                <Zap size={12} />
                {(stats.executionMs / 1000).toFixed(2)}s · {stats.grid.refinedCells.toLocaleString()} units
              </span>

              {stats.earlyWarning?.triggered ? (
                <button
                  className="status-pill alert"
                  onClick={() => {
                    setMinProbCutoff(0.75);
                    setActiveLayer('probability');
                    setActiveTab('map');
                  }}
                  title="Click to isolate extreme-risk units on map"
                >
                  <AlertTriangle size={12} />
                  {stats.earlyWarning.extremeCells.toLocaleString()} Extreme Alert
                </button>
              ) : (
                <span className="status-pill">
                  <CheckCircle2 size={12} color="#10b981" />
                  Nominal ({stats.rainfall?.source})
                </span>
              )}
            </>
          )}

          <button
            className="primary-run-btn"
            onClick={() => runSimulation(region, mode)}
            disabled={loading}
          >
            {loading ? <RefreshCw size={14} className="spin" /> : <Play size={14} />}
            {loading ? 'Running...' : 'Run Twin'}
          </button>
        </div>
      </header>

      {/* CONNECTED WORKSPACE SPLIT */}
      <div className="workspace-split">
        {/* LEFT PRECISION CONTROL DOCK */}
        <aside className="control-dock">
          {/* Dynamic or Live Stream Block */}
          <div className="dock-block">
            <div className="dock-title">
              <span>{mode === 'live' ? 'Live Open-Meteo Stream' : mode === 'dynamic' ? 'Dynamic Twin Inputs' : 'Historical Monsoon Stream'}</span>
              {mode === 'live' ? <Radio size={13} color="#10b981" /> : <CloudRain size={13} />}
            </div>

            {mode === 'live' && stats?.rainfall && (
              <div className="live-telemetry-box">
                <div style={{ display: 'flex', justifyContent: 'space-between', color: '#6ee7b7', fontWeight: 600 }}>
                  <span>{stats.rainfall.source}</span>
                  <span className="mono">{stats.rainfall.synced_utc?.slice(11)}</span>
                </div>
                <div style={{ fontSize: '0.69rem', color: 'var(--text-secondary)' }}>
                  Window: {stats.rainfall.window} ({stats.rainfall.stations?.length || 9} spatial stations)
                </div>
                <div className="live-grid">
                  <div className="live-stat">
                    <span>Mean / Max Rain</span>
                    <strong>{stats.rainfall.mean_total_mm} / {stats.rainfall.max_total_mm} mm</strong>
                  </div>
                  <div className="live-stat">
                    <span>Live Soil Moisture</span>
                    <strong>{((stats.rainfall.mean_soil_moisture || 0) * 100).toFixed(1)}%</strong>
                  </div>
                  <div className="live-stat">
                    <span>Mean Temp</span>
                    <strong>{stats.rainfall.mean_temp_c}°C</strong>
                  </div>
                  <div className="live-stat">
                    <span>Peak Risk P</span>
                    <strong>{stats.probRange?.max?.toFixed(3)}</strong>
                  </div>
                </div>
                <label className="check-row" style={{ marginTop: 3 }}>
                  <span>Show 9 Live Stations on Map</span>
                  <input
                    type="checkbox"
                    checked={showLiveStations}
                    onChange={(e) => setShowLiveStations(e.target.checked)}
                  />
                </label>
              </div>
            )}

            {mode === 'historical' && stats?.rainfall && (
              <div style={{ fontSize: '0.74rem', color: 'var(--text-secondary)', lineHeight: 1.45 }}>
                Source: <strong style={{ color: 'var(--text-primary)' }}>{stats.rainfall.source}</strong>
                <br />
                Mean cumulative: <span className="mono">{stats.rainfall.mean_total_mm?.toFixed(0)} mm</span> · Peak:{' '}
                <span className="mono">{stats.rainfall.max_total_mm?.toFixed(0)} mm</span>
              </div>
            )}

            {mode === 'dynamic' && (
              <>
                <div className="preset-row">
                  <button
                    className="mini-btn"
                    onClick={() => {
                      setRainInput(25);
                      runSimulation(region, 'dynamic', 25);
                    }}
                  >
                    Light 25mm
                  </button>
                  <button
                    className="mini-btn"
                    onClick={() => {
                      setRainInput(140);
                      runSimulation(region, 'dynamic', 140);
                    }}
                  >
                    Heavy 140mm
                  </button>
                  <button
                    className="mini-btn"
                    onClick={() => {
                      setRainInput(300);
                      runSimulation(region, 'dynamic', 300);
                    }}
                  >
                    Storm 300mm
                  </button>
                </div>

                <div className="slider-group">
                  <div className="slider-meta">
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

                <div className="slider-group">
                  <div className="slider-meta">
                    <span>Duration</span>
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

                <div className="slider-group">
                  <div className="slider-meta">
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
              </>
            )}

            <div className="slider-group">
              <div className="slider-meta">
                <span>Refinement Threshold (Tₕ)</span>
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

            {loading && (
              <div style={{ fontSize: '0.72rem', color: 'var(--accent-teal)' }}>
                {progress.status} ({progress.progress}%)
              </div>
            )}
            {error && (
              <div style={{ fontSize: '0.73rem', color: '#fda4af' }}>{error}</div>
            )}
          </div>

          {/* Synchronized Hazard Layers */}
          <div className="dock-block">
            <div className="dock-title">
              <span>Synchronized Hazard Layer</span>
              <Layers size={13} />
            </div>
            <div className="layer-stack">
              {LAYERS.map((l) => (
                <button
                  key={l.id}
                  className={`layer-btn ${activeLayer === l.id ? 'active' : ''}`}
                  onClick={() => setActiveLayer(l.id)}
                >
                  <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span className="layer-swatch" style={{ background: l.color }} />
                    {l.name}
                  </span>
                </button>
              ))}
            </div>
          </div>

          {/* Spatial Mesh & Overlay Controls */}
          <div className="dock-block">
            <div className="dock-title">
              <span>Adaptive Mesh & Overlays</span>
              <Sliders size={13} />
            </div>
            <div className="slider-group">
              <div className="slider-meta">
                <span>Min Probability Cutoff</span>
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
            <label className="check-row">
              <span>Highlight L1 / L2 Quadtree Mesh</span>
              <input
                type="checkbox"
                checked={showAdaptiveMesh}
                onChange={(e) => setShowAdaptiveMesh(e.target.checked)}
              />
            </label>
            <label className="check-row">
              <span>Overlay Historical Disasters</span>
              <input
                type="checkbox"
                checked={showHistoricalEvents}
                onChange={(e) => setShowHistoricalEvents(e.target.checked)}
              />
            </label>
          </div>
        </aside>

        {/* RIGHT STAGE COLUMN */}
        <section className="stage-column">
          <div className="subnav-bar">
            <div className="tab-group">
              <button
                className={`view-tab ${activeTab === 'map' ? 'active' : ''}`}
                onClick={() => setActiveTab('map')}
              >
                <MapIcon size={14} /> 2D Multi-Hazard GIS
              </button>
              <button
                className={`view-tab ${activeTab === '3d' ? 'active' : ''}`}
                onClick={() => setActiveTab('3d')}
              >
                <Mountain size={14} /> 3D Animated Terrain
              </button>
              <button
                className={`view-tab ${activeTab === 'scenarios' ? 'active' : ''}`}
                onClick={() => setActiveTab('scenarios')}
              >
                <CloudRain size={14} /> Scenario Lab (Fig. 7)
              </button>
              <button
                className={`view-tab ${activeTab === 'analytics' ? 'active' : ''}`}
                onClick={() => setActiveTab('analytics')}
              >
                <BarChart3 size={14} /> Distributions & Telemetry
              </button>
            </div>

            {stats && (
              <div className="inline-metrics">
                <span>
                  Graph: <strong>{stats.grid.graphEdges.toLocaleString()}</strong> edges
                </span>
                <span>
                  Mesh:{' '}
                  <strong>
                    {Object.entries(stats.grid.refinement.level_breakdown)
                      .map(([k, v]) => `${k}:${v}`)
                      .join(' · ')}
                  </strong>
                </span>
                <span>
                  Max Flood/Slide:{' '}
                  <strong>
                    {stats.floodRange.max.toFixed(2)}/{stats.stressRange.max.toFixed(2)}
                  </strong>
                </span>
              </div>
            )}
          </div>

          <div className="stage-viewport">
            {activeTab === 'map' && (
              <div className="map-canvas-wrap">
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
                  {liveStations.map((st) => (
                    <CircleMarker
                      key={`st-${st.id}`}
                      center={[st.lat, st.lon]}
                      radius={6}
                      pathOptions={{
                        color: '#090b10',
                        weight: 1.5,
                        fillColor: '#2dd4bf',
                        fillOpacity: 0.95,
                      }}
                    >
                      <Popup>
                        <div style={{ color: '#0f172a', fontSize: '0.78rem' }}>
                          <strong>Open-Meteo Station #{st.id}</strong><br />
                          Rain (5d+48h): {st.total_mm} mm<br />
                          Soil Moisture: {(st.soil_moisture * 100).toFixed(1)}%<br />
                          Temp: {st.temp_c}°C
                        </div>
                      </Popup>
                    </CircleMarker>
                  ))}
                  {showHistoricalEvents &&
                    events.map((ev, idx) => (
                      <CircleMarker
                        key={`ev-${ev.lat}-${ev.lon}-${idx}`}
                        center={[ev.lat, ev.lon]}
                        radius={4.5}
                        pathOptions={{
                          color: '#ffffff',
                          weight: 1,
                          fillColor: ev.type.includes('landslide') ? '#f59e0b' : '#38bdf8',
                          fillOpacity: 0.9,
                        }}
                      >
                        <Popup>
                          <div style={{ color: '#0f172a', fontSize: '0.78rem' }}>
                            <strong>{ev.location}</strong> ({ev.year})<br />
                            Event: {ev.type}
                          </div>
                        </Popup>
                      </CircleMarker>
                    ))}
                </MapContainer>

                {/* Basemap & Quick Layer HUD */}
                <div className="map-float-top">
                  <div className="glass-pill-bar">
                    {BASEMAPS.map((b) => (
                      <button
                        key={b.id}
                        className={`seg-btn ${basemap === b.id ? 'active' : ''}`}
                        onClick={() => setBasemap(b.id)}
                      >
                        {b.name}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Floating Patent Severity Legend (610) */}
                <div className="legend-card">
                  <div style={{ fontSize: '0.76rem', fontWeight: 600 }}>
                    {activeLayerMeta.name}
                  </div>
                  <div
                    className="legend-bar"
                    style={{
                      background:
                        activeLayer === 'flood'
                          ? 'linear-gradient(90deg, #0f2738, #0284c7, #38bdf8, #2dd4bf)'
                          : activeLayer === 'landslide'
                          ? 'linear-gradient(90deg, #1f2937, #b45309, #f59e0b, #fde047)'
                          : activeLayer === 'diff_extreme'
                          ? 'linear-gradient(90deg, #1e293b, #0284c7, #f59e0b, #f43f5e)'
                          : 'linear-gradient(90deg, #10b981, #fbbf24, #f97316, #f43f5e)',
                    }}
                  />
                  <div className="legend-labels">
                    <span>0.0 Low</span>
                    <span>0.25</span>
                    <span>0.50 High</span>
                    <span>0.75+ Ext</span>
                  </div>
                  {showAdaptiveMesh && (
                    <div style={{ fontSize: '0.67rem', color: 'var(--text-muted)', marginTop: 5 }}>
                      Teal border = L1 refined · White border = L2 ultra-fine
                    </div>
                  )}
                </div>

                {/* Node Tuple Inspector */}
                {selectedCell && (
                  <div className="inspector-panel">
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <div>
                        <div style={{ fontSize: '0.82rem', fontWeight: 700 }}>
                          Node #{selectedCell.cell_id} · Level {selectedCell.level}
                        </div>
                        <div style={{ fontSize: '0.69rem', color: 'var(--text-muted)' }}>
                          Spatial Unit: {selectedCell.res_m} m × {selectedCell.res_m} m
                        </div>
                      </div>
                      <button
                        onClick={() => setSelectedCell(null)}
                        style={{
                          background: 'transparent',
                          border: 'none',
                          color: 'var(--text-secondary)',
                          cursor: 'pointer',
                          fontSize: '0.95rem',
                        }}
                      >
                        ✕
                      </button>
                    </div>

                    <div className="inspector-cells">
                      <div className="inspector-cell">
                        <span>Elevation (eᵢ)</span>
                        <strong>{selectedCell.elev} m</strong>
                      </div>
                      <div className="inspector-cell">
                        <span>Slope (sᵢ)</span>
                        <strong>{selectedCell.slope}°</strong>
                      </div>
                      <div className="inspector-cell">
                        <span>Rain Memory (Mᵢ)</span>
                        <strong>{selectedCell.memory}</strong>
                      </div>
                      <div className="inspector-cell">
                        <span>Resistance (Rₜₑᵣᵣ)</span>
                        <strong>{selectedCell.resistance}</strong>
                      </div>
                      <div className="inspector-cell">
                        <span>Flood Risk</span>
                        <strong style={{ color: '#38bdf8' }}>{selectedCell.flood}</strong>
                      </div>
                      <div className="inspector-cell">
                        <span>Landslide Stress</span>
                        <strong style={{ color: '#f59e0b' }}>{selectedCell.landslide}</strong>
                      </div>
                      <div className="inspector-cell">
                        <span>Hazard Prob</span>
                        <strong style={{ color: '#f43f5e' }}>{selectedCell.probability}</strong>
                      </div>
                      <div className="inspector-cell">
                        <span>Severity</span>
                        <strong style={{ textTransform: 'uppercase' }}>{selectedCell.risk_level}</strong>
                      </div>
                    </div>

                    <div style={{ marginTop: 9, display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '0.7rem', color: 'var(--text-secondary)' }}>
                      <span className="mono">
                        N:{selectedCell.normal_prob} · H:{selectedCell.heavy_prob} · E:{selectedCell.extreme_prob}
                      </span>
                      <button
                        className="mini-btn"
                        onClick={() => setActiveTab('3d')}
                      >
                        View in 3D →
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {activeTab === '3d' && (
              <ThreeDValleySimulation
                surface3d={surface3d}
                regionName={stats?.regionName || activeRegionObj.name}
                stats={stats}
                activeLayer={activeLayer}
                onChangeLayer={setActiveLayer}
                selectedCell={selectedCell}
              />
            )}

            {activeTab === 'scenarios' && stats?.scenarios && (
              <div className="panel-scroll">
                <div className="grid-3">
                  {[
                    { key: 'normal', title: 'Normal Rainfall (702)', accent: '#10b981' },
                    { key: 'heavy', title: 'Heavy Rainfall (704)', accent: '#fbbf24' },
                    { key: 'extreme', title: 'Extreme Monsoon (706)', accent: '#f43f5e' },
                  ].map((sc) => {
                    const data = stats.scenarios[sc.key];
                    return (
                      <div key={sc.key} className="card-box">
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                          <strong style={{ fontSize: '0.86rem' }}>{sc.title}</strong>
                          <span className="mono" style={{ color: sc.accent, fontSize: '0.8rem', fontWeight: 700 }}>
                            Mean P: {data.meanProb.toFixed(3)}
                          </span>
                        </div>
                        <div style={{ marginTop: 8, fontSize: '0.75rem', color: 'var(--text-secondary)' }}>
                          P95: <span className="mono">{data.p95Prob.toFixed(3)}</span> · Max:{' '}
                          <span className="mono">{data.maxProb.toFixed(3)}</span>
                        </div>
                        <div style={{ marginTop: 5, fontSize: '0.74rem', color: 'var(--text-primary)' }}>
                          Dynamic Mesh: <span className="mono">{data.totalCells.toLocaleString()}</span> units (
                          {Object.entries(data.levels)
                            .map(([k, v]) => `${k}:${v}`)
                            .join(', ')}
                          )
                        </div>
                        <div style={{ marginTop: 8, display: 'flex', gap: 8, fontSize: '0.7rem' }} className="mono">
                          <span>L:{data.riskCounts.low}</span>
                          <span>M:{data.riskCounts.medium}</span>
                          <span style={{ color: '#f59e0b' }}>H:{data.riskCounts.high}</span>
                          <span style={{ color: '#f43f5e' }}>E:{data.riskCounts.extreme}</span>
                        </div>
                        <button
                          className="mini-btn"
                          style={{ marginTop: 11, width: '100%', padding: '7px' }}
                          onClick={() => {
                            setActiveLayer(`${sc.key}_prob`);
                            setActiveTab('map');
                          }}
                        >
                          Inspect Scenario on GIS Map
                        </button>
                      </div>
                    );
                  })}
                </div>

                <div className="grid-2">
                  <div className="card-box">
                    <h3>Scenario Risk Escalation (High & Extreme Units)</h3>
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
                          marker: { color: '#f59e0b' },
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
                          marker: { color: '#f43f5e' },
                        },
                      ]}
                      layout={{
                        barmode: 'group',
                        paper_bgcolor: 'transparent',
                        plot_bgcolor: 'transparent',
                        font: { color: '#d1d5db', size: 11 },
                        margin: { l: 48, r: 16, t: 12, b: 36 },
                        legend: { orientation: 'h', y: -0.2 },
                      }}
                      useResizeHandler
                      style={{ width: '100%', height: 290 }}
                      config={{ displaylogo: false, responsive: true }}
                    />
                  </div>

                  <div className="card-box">
                    <h3>Dynamic Adaptive Mesh Refinement ([0126])</h3>
                    <Plot
                      data={[
                        {
                          type: 'bar',
                          name: 'L0 Coarse',
                          x: ['Normal', 'Heavy', 'Extreme'],
                          y: [
                            stats.scenarios.normal.levels.L0 || 0,
                            stats.scenarios.heavy.levels.L0 || 0,
                            stats.scenarios.extreme.levels.L0 || 0,
                          ],
                          marker: { color: '#374151' },
                        },
                        {
                          type: 'bar',
                          name: 'L1 Refined',
                          x: ['Normal', 'Heavy', 'Extreme'],
                          y: [
                            stats.scenarios.normal.levels.L1 || 0,
                            stats.scenarios.heavy.levels.L1 || 0,
                            stats.scenarios.extreme.levels.L1 || 0,
                          ],
                          marker: { color: '#2dd4bf' },
                        },
                        {
                          type: 'bar',
                          name: 'L2 Ultra-Fine',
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
                        font: { color: '#d1d5db', size: 11 },
                        margin: { l: 48, r: 16, t: 12, b: 36 },
                        legend: { orientation: 'h', y: -0.2 },
                      }}
                      useResizeHandler
                      style={{ width: '100%', height: 290 }}
                      config={{ displaylogo: false, responsive: true }}
                    />
                  </div>
                </div>
              </div>
            )}

            {activeTab === 'analytics' && stats && (
              <div className="panel-scroll">
                <div className="grid-2">
                  <div className="card-box">
                    <h3>Probability Histogram & Cumulative Distribution ([0119])</h3>
                    <Plot
                      data={[
                        {
                          type: 'bar',
                          name: 'Spatial Units',
                          x: stats.distribution.bin_edges.slice(0, -1),
                          y: stats.distribution.counts,
                          marker: { color: '#2dd4bf' },
                        },
                        {
                          type: 'scatter',
                          mode: 'lines+markers',
                          name: 'CDF',
                          yaxis: 'y2',
                          x: stats.distribution.bin_edges.slice(0, -1),
                          y: stats.distribution.cdf,
                          line: { color: '#f59e0b', width: 2.5 },
                        },
                      ]}
                      layout={{
                        paper_bgcolor: 'transparent',
                        plot_bgcolor: 'transparent',
                        font: { color: '#d1d5db', size: 11 },
                        margin: { l: 48, r: 48, t: 12, b: 36 },
                        xaxis: { title: 'Hazard Probability' },
                        yaxis: { title: 'Units' },
                        yaxis2: { title: 'CDF', overlaying: 'y', side: 'right', range: [0, 1] },
                        legend: { orientation: 'h', y: -0.22 },
                      }}
                      useResizeHandler
                      style={{ width: '100%', height: 290 }}
                      config={{ displaylogo: false, responsive: true }}
                    />
                  </div>

                  <div className="card-box">
                    <h3>Temporal Digital Twin Evolution (Rainfall → Hazard)</h3>
                    <Plot
                      data={[
                        {
                          type: 'bar',
                          name: 'Mean Rain (mm)',
                          x: stats.timeline.map((t) => `T${t.step}`),
                          y: stats.timeline.map((t) => t.mean_rain_mm),
                          marker: { color: 'rgba(56, 189, 248, 0.45)' },
                        },
                        {
                          type: 'scatter',
                          mode: 'lines+markers',
                          name: 'P95 Hazard Prob',
                          yaxis: 'y2',
                          x: stats.timeline.map((t) => `T${t.step}`),
                          y: stats.timeline.map((t) => t.p95_prob),
                          line: { color: '#f43f5e', width: 2.5 },
                        },
                        {
                          type: 'scatter',
                          mode: 'lines',
                          name: 'Mean Prob',
                          yaxis: 'y2',
                          x: stats.timeline.map((t) => `T${t.step}`),
                          y: stats.timeline.map((t) => t.mean_prob),
                          line: { color: '#fbbf24', width: 2, dash: 'dot' },
                        },
                      ]}
                      layout={{
                        paper_bgcolor: 'transparent',
                        plot_bgcolor: 'transparent',
                        font: { color: '#d1d5db', size: 11 },
                        margin: { l: 48, r: 48, t: 12, b: 36 },
                        yaxis: { title: 'Rainfall (mm)' },
                        yaxis2: { title: 'Probability', overlaying: 'y', side: 'right', range: [0, 1] },
                        legend: { orientation: 'h', y: -0.22 },
                      }}
                      useResizeHandler
                      style={{ width: '100%', height: 290 }}
                      config={{ displaylogo: false, responsive: true }}
                    />
                  </div>
                </div>

                <div className="grid-2">
                  <div className="card-box">
                    <h3>Module Execution Timings (Sub-Second Breakdown)</h3>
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
                          marker: { color: '#2dd4bf' },
                        },
                      ]}
                      layout={{
                        paper_bgcolor: 'transparent',
                        plot_bgcolor: 'transparent',
                        font: { color: '#d1d5db', size: 11 },
                        margin: { l: 150, r: 24, t: 10, b: 36 },
                        xaxis: { title: 'Milliseconds (ms)' },
                      }}
                      useResizeHandler
                      style={{ width: '100%', height: 270 }}
                      config={{ displaylogo: false, responsive: true }}
                    />
                  </div>

                  <div className="card-box">
                    <h3>Patent Alignment & Static Export</h3>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 7, fontSize: '0.77rem', color: 'var(--text-secondary)' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <CheckCircle2 size={14} color="#10b981" /> Directed Graph G=(V,E) with CSR sparse downhill flow
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <CheckCircle2 size={14} color="#10b981" /> Rainfall Memory State with temporal accumulation & decay
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <CheckCircle2 size={14} color="#10b981" /> Dual Flood + Landslide + Soil Saturation + Resistance
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <CheckCircle2 size={14} color="#10b981" /> Quadtree Adaptive Refinement + Claim 8 Graph Re-evaluation
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <CheckCircle2 size={14} color="#10b981" /> Per-Scenario Dynamic Refinement (Claim 9)
                      </div>
                    </div>
                    <button
                      className="primary-run-btn"
                      style={{ marginTop: 14, width: '100%', justifyContent: 'center' }}
                      onClick={handleGeneratePlots}
                      disabled={plotsLoading}
                    >
                      {plotsLoading ? 'Rendering PNGs...' : 'Export Static Publication Plots (PNG)'}
                    </button>
                  </div>
                </div>

                {plots && plots.length > 0 && (
                  <div className="plots-wrap">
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
        </section>
      </div>
    </div>
  );
}
