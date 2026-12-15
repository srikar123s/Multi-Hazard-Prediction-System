import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  MapContainer,
  TileLayer,
  CircleMarker,
  Popup,
} from 'react-leaflet';
import createPlotlyComponent from 'react-plotly.js/factory';
import Plotly from 'plotly.js-dist-min';
import {
  Activity,
  AlertCircle,
  BookOpen,
  Calendar,
  CloudRain,
  Compass,
  Download,
  Droplets,
  Eye,
  FlaskConical,
  GitBranch,
  HelpCircle,
  Home,
  Layers,
  Map as MapIcon,
  Mountain,
  RefreshCw,
  Sliders,
  Sparkles,
  ZoomIn,
} from 'lucide-react';
import './App.css';
import { apiUrl } from './api';
import {
  FlowCorridorsLayer,
  HazardGeoJsonLayer,
  MapController,
} from './MapComponents';
import { BASEMAPS } from './mapUtils';
import ThreeDValleySimulation from './ThreeDValleySimulation';

const Plot = createPlotlyComponent(Plotly);

const REGIONS = [
  { id: 'uttarakhand', name: 'Uttarakhand', center: [30.0, 79.25], zoom: 7 },
  { id: 'western_ghats', name: 'Western Ghats', center: [14.75, 75.9], zoom: 6 },
  { id: 'assam', name: 'Assam', center: [26.4, 93.0], zoom: 7 },
];

const NAV_ITEMS = [
  { id: 'overview', label: 'Overview', icon: Home },
  { id: 'live', label: 'Live Conditions', icon: CloudRain },
  { id: 'maps', label: 'Risk Maps', icon: MapIcon },
  { id: '3d', label: '3D Terrain', icon: Mountain },
  { id: 'flow', label: 'How Water Flows', icon: Droplets },
  { id: 'refine', label: 'Smart Terrain Detail', icon: ZoomIn },
  { id: 'scenarios', label: 'Scenario Lab', icon: Sliders },
  { id: 'historical', label: 'Historical Events', icon: Calendar },
  { id: 'research', label: 'Research & Validation', icon: FlaskConical },
  { id: 'about', label: 'About & Help', icon: HelpCircle },
];

function getLayerCatalog(simpleView) {
  return [
    {
      id: 'probability',
      name: simpleView ? 'Combined Danger Level' : 'Calibrated Hazard Probability (608)',
      desc: simpleView
        ? 'See areas that may be affected by flooding, landslides or both.'
        : 'Logistic-calibrated composite flood & landslide hazard probability.',
    },
    {
      id: 'flood',
      name: simpleView ? 'Flood Risk' : 'Flood Susceptibility Index (602)',
      desc: simpleView
        ? 'See where rainwater collects in valleys and rivers.'
        : 'Normalized hydrological accumulation from upstream graph flow.',
    },
    {
      id: 'landslide',
      name: simpleView ? 'Landslide Risk' : 'Landslide Susceptibility (604)',
      desc: simpleView
        ? 'See where wet and steep slopes may become unstable.'
        : 'Slope-saturation-resistance instability estimate.',
    },
    {
      id: 'risk',
      name: simpleView ? 'Weighted Risk Score' : 'Composite Hazard Index (606)',
      desc: simpleView
        ? 'Blended score combining 55% flood and 45% landslide factors.'
        : 'Weighted multi-hazard combination with joint interaction term.',
    },
  ];
}

function downloadTextFile(filename, content, mime = 'application/json') {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export default function App() {
  const [activeNav, setActiveNav] = useState('overview');
  const [simpleView, setSimpleView] = useState(true);

  const [region, setRegion] = useState('uttarakhand');
  const [mode, setMode] = useState('live');
  const [activeLayer, setActiveLayer] = useState('probability');
  const [basemap, setBasemap] = useState('topo');
  const [sideBySide, setSideBySide] = useState(false);

  // What-If / Scenario parameters
  const [rainInput, setRainInput] = useState(140);
  const [durationDays, setDurationDays] = useState(7);
  const [initialSat, setInitialSat] = useState(0.15);
  const [refineThresh, setRefineThresh] = useState(0.48);

  // Historical Replay dates (CHIRPS Aug 2018)
  const [histStart, setHistStart] = useState('2018-08-01');
  const [histEnd, setHistEnd] = useState('2018-08-30');

  // Map filters & overlays
  const [minProbCutoff, setMinProbCutoff] = useState(0.0);
  const [showAdaptiveMesh, setShowAdaptiveMesh] = useState(true);
  const [showHistoricalEvents, setShowHistoricalEvents] = useState(true);
  const [resetMapToken, setResetMapToken] = useState(0);

  // Simulation State
  const [loading, setLoading] = useState(false);
  const [progress, setProgress] = useState({ progress: 0, status: 'Ready' });
  const [error, setError] = useState('');
  const [geoData, setGeoData] = useState(null);
  const [stats, setStats] = useState(null);
  const [surface3d, setSurface3d] = useState(null);
  const [flowCorridors, setFlowCorridors] = useState([]);
  const [plots, setPlots] = useState(null);
  const [plotsLoading, setPlotsLoading] = useState(false);
  const [eventsData, setEventsData] = useState({ count: 0, total_dataset_rows: 0, events: [] });
  const [mlStatus, setMlStatus] = useState(null);
  const [selectedCell, setSelectedCell] = useState(null);
  const [nodeNeighbors, setNodeNeighbors] = useState(null);

  // Race condition protection
  const abortRef = useRef(null);
  const reqSeqRef = useRef(0);
  const pollRef = useRef(null);

  const stopPolling = () => {
    if (pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
  };

  const runSimulation = useCallback(
    async ({
      targetRegion = region,
      targetMode = mode,
      targetRain = rainInput,
      targetDuration = durationDays,
      targetSat = initialSat,
      targetThresh = refineThresh,
      targetStart = histStart,
      targetEnd = histEnd,
      forceRefresh = false,
    } = {}) => {
      if (abortRef.current) {
        abortRef.current.abort();
      }
      const controller = new AbortController();
      abortRef.current = controller;
      const mySeq = ++reqSeqRef.current;

      setLoading(true);
      setError('');
      setSelectedCell(null);
      setNodeNeighbors(null);
      setProgress({ progress: 10, status: 'Running terrain graph simulation...' });

      stopPolling();
      pollRef.current = setInterval(async () => {
        try {
          const r = await fetch(apiUrl('/api/progress'));
          if (r.ok && reqSeqRef.current === mySeq) {
            setProgress(await r.json());
          }
        } catch {
          // ignore transient poll errors
        }
      }, 280);

      try {
        const resp = await fetch(apiUrl('/api/simulate'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            region: targetRegion,
            mode: targetMode,
            rainfall: targetRain,
            duration_days: targetDuration,
            initial_saturation: targetSat,
            refine_threshold: targetThresh,
            max_depth: 2,
            start_date: targetMode === 'historical' ? targetStart : null,
            end_date: targetMode === 'historical' ? targetEnd : null,
            generate_plots: false,
            force_refresh: forceRefresh,
          }),
        });

        if (!resp.ok) {
          const body = await resp.json().catch(() => ({}));
          throw new Error(body.detail || `Backend returned HTTP ${resp.status}`);
        }

        const data = await resp.json();
        if (reqSeqRef.current !== mySeq) return; // stale response discarded

        setGeoData(data.inline_geojson);
        setStats(data.stats);
        setSurface3d(data.surface3d);
        setFlowCorridors(data.flowCorridors || []);
        setPlots(data.plots || null);
        setProgress({
          progress: 100,
          status: `Simulation complete (${(data.stats.executionMs / 1000).toFixed(2)}s)`,
        });
      } catch (err) {
        if (err.name === 'AbortError') return;
        if (reqSeqRef.current !== mySeq) return;
        setError(err.message || 'Simulation request failed');
      } finally {
        if (reqSeqRef.current === mySeq) {
          stopPolling();
          setLoading(false);
        }
      }
    },
    [region, mode, rainInput, durationDays, initialSat, refineThresh, histStart, histEnd]
  );

  // Load historical disaster events & ML status when region changes
  useEffect(() => {
    fetch(apiUrl(`/api/events/${region}`))
      .then((r) => (r.ok ? r.json() : { count: 0, total_dataset_rows: 0, events: [] }))
      .then((d) => setEventsData(d))
      .catch(() => setEventsData({ count: 0, total_dataset_rows: 0, events: [] }));
  }, [region]);

  useEffect(() => {
    fetch(apiUrl('/api/ml-status'))
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => setMlStatus(d))
      .catch(() => setMlStatus(null));

    runSimulation({ targetRegion: 'uttarakhand', targetMode: 'live' });
    return () => {
      stopPolling();
      if (abortRef.current) abortRef.current.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Fetch upstream/downstream graph neighbors when a cell is clicked
  const handleSelectCell = useCallback(
    async (props) => {
      setSelectedCell(props);
      if (!stats?.simId || props?.cell_id === undefined) return;
      try {
        const res = await fetch(
          apiUrl(`/api/graph-neighbors?sim_id=${encodeURIComponent(stats.simId)}&cell_id=${props.cell_id}`)
        );
        if (res.ok) {
          setNodeNeighbors(await res.json());
        }
      } catch {
        setNodeNeighbors(null);
      }
    },
    [stats?.simId]
  );

  const handleRegionChange = (newRegion) => {
    setRegion(newRegion);
    runSimulation({ targetRegion: newRegion, targetMode: mode });
  };

  const handleModeSwitch = (newMode) => {
    setMode(newMode);
    runSimulation({ targetRegion: region, targetMode: newMode });
  };

  const handleExportCsv = () => {
    if (!geoData?.features?.length) return;
    const headers = [
      'cell_id', 'level', 'res_m', 'elev', 'slope', 'resistance',
      'memory', 'saturation', 'flood', 'landslide', 'risk', 'probability', 'risk_level',
    ];
    const rows = geoData.features.map((f) =>
      headers.map((h) => f.properties?.[h] ?? '').join(',')
    );
    downloadTextFile(
      `${region}_${mode}_cells.csv`,
      [headers.join(','), ...rows].join('\n'),
      'text/csv'
    );
  };

  const handleExportGeoJson = () => {
    if (!geoData) return;
    downloadTextFile(`${region}_${mode}.geojson`, JSON.stringify(geoData));
  };

  const handleExportMetadata = () => {
    if (!stats) return;
    downloadTextFile(`${region}_${mode}_metadata.json`, JSON.stringify(stats, null, 2));
  };

  const handleExportPlots = async () => {
    setPlotsLoading(true);
    try {
      const resp = await fetch(apiUrl('/api/generate-plots'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          region,
          mode,
          rainfall: rainInput,
          duration_days: durationDays,
          initial_saturation: initialSat,
          refine_threshold: refineThresh,
          start_date: mode === 'historical' ? histStart : null,
          end_date: mode === 'historical' ? histEnd : null,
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
  const activeBasemap = BASEMAPS.find((b) => b.id === basemap) || BASEMAPS[0];
  const layerCatalog = getLayerCatalog(simpleView);
  const activeLayerMeta = layerCatalog.find((l) => l.id === activeLayer) || layerCatalog[0];

  // Live Data Status Badge (Section 6)
  const freshness = stats?.rainfall?.freshness;
  const statusClass =
    error
      ? 'failed'
      : mode !== 'live'
      ? 'neutral'
      : freshness === 'fresh'
      ? 'fresh'
      : freshness === 'cached'
      ? 'cached'
      : 'failed';

  const statusText =
    error
      ? 'API Error'
      : mode === 'live'
      ? freshness === 'fresh'
        ? 'Live Data: Fresh'
        : 'Live Data: Cached'
      : mode === 'historical'
      ? 'Historical Archive'
      : 'What-If Scenario';

  return (
    <div className="studio-shell">
      {/* HEADER */}
      <header className="studio-header">
        <div className="header-top-row">
          <div className="brand-area">
            <div className="brand-emblem">
              <GitBranch size={19} />
            </div>
            <div>
              <h1 className="brand-title">TerrainTwin Studio</h1>
              <p className="brand-subtitle">
                {simpleView
                  ? 'Understand rainfall, flooding and landslide risk through a living digital model of the landscape.'
                  : 'Adaptive Terrain Graph Digital Twin · Patent Application IN202641065384 A1 (VIT)'}
              </p>
            </div>
          </div>

          <div className="header-controls">
            {/* Region Switcher */}
            <div className="region-select-group" role="group" aria-label="Choose region">
              {REGIONS.map((r) => (
                <button
                  key={r.id}
                  className={`seg-pill ${region === r.id ? 'active' : ''}`}
                  onClick={() => handleRegionChange(r.id)}
                >
                  {r.name}
                </button>
              ))}
            </div>

            {/* Mode Switcher */}
            <div className="region-select-group" role="group" aria-label="Operating mode">
              <button
                className={`seg-pill ${mode === 'live' ? 'active' : ''}`}
                onClick={() => handleModeSwitch('live')}
              >
                Live
              </button>
              <button
                className={`seg-pill ${mode === 'historical' ? 'active' : ''}`}
                onClick={() => handleModeSwitch('historical')}
              >
                Historical
              </button>
              <button
                className={`seg-pill ${mode === 'dynamic' ? 'active' : ''}`}
                onClick={() => handleModeSwitch('dynamic')}
              >
                What-If
              </button>
            </div>

            {/* Live Status Indicator */}
            <span className={`status-chip ${statusClass}`}>
              <span className={`dot ${statusClass}`} />
              {statusText}
            </span>

            {/* Simple vs Technical Toggle */}
            <button
              className="btn-secondary"
              onClick={() => setSimpleView((v) => !v)}
              title="Switch between easy-to-read Simple View and Technical Researcher View"
            >
              <Eye size={14} />
              {simpleView ? 'Simple View' : 'Technical View'}
            </button>
          </div>
        </div>

        {/* Section Navigation */}
        <nav className="nav-strip" aria-label="Main sections">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                className={`nav-tab ${activeNav === item.id ? 'active' : ''}`}
                onClick={() => setActiveNav(item.id)}
              >
                <Icon size={14} />
                {item.label}
              </button>
            );
          })}
        </nav>
      </header>

      {/* MAIN CONTENT */}
      <main className="studio-main">
        {loading && (
          <div className="progress-banner">
            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span>{progress.status}</span>
              <span className="mono">{progress.progress}%</span>
            </div>
            <div className="progress-track">
              <div className="progress-fill" style={{ width: `${progress.progress}%` }} />
            </div>
          </div>
        )}

        {error && (
          <div className="error-banner" role="alert">
            <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <AlertCircle size={18} />
              <strong>Unable to complete request:</strong> {error}
            </span>
            <button
              className="btn-secondary"
              onClick={() => runSimulation({ forceRefresh: true })}
            >
              <RefreshCw size={14} /> Retry
            </button>
          </div>
        )}

        {/* 1. OVERVIEW (HOME) */}
        {activeNav === 'overview' && (
          <>
            <div className="card-soft-blue" style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 14 }}>
              <div>
                <h2 className="section-heading">
                  {activeRegionObj.name} — Living Landscape Overview
                </h2>
                <p className="section-desc">
                  {simpleView
                    ? 'We divide the land into grid squares, connect higher ground to lower ground, track how wet the soil is, and zoom in on risky areas.'
                    : `Simulation ID ${stats?.simId || '—'} · Mode: ${mode.toUpperCase()} · Source: ${stats?.rainfall?.source || '—'}`}
                </p>
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                <button className="btn-primary" onClick={() => setActiveNav('maps')}>
                  <MapIcon size={14} /> View Risk Maps
                </button>
                <button className="btn-secondary" onClick={() => setActiveNav('3d')}>
                  <Mountain size={14} /> Explore 3D Terrain
                </button>
                <button className="btn-secondary" onClick={() => setActiveNav('scenarios')}>
                  <Sliders size={14} /> Simulate Heavy Rain
                </button>
                <button
                  className="btn-secondary"
                  onClick={() => runSimulation({ targetMode: 'live', forceRefresh: true })}
                >
                  <RefreshCw size={14} className={loading ? 'spin' : ''} /> Check Live Conditions
                </button>
              </div>
            </div>

            {stats && (
              <div className="kpi-row">
                <div className="kpi-box">
                  <div className="kpi-label">
                    {simpleView ? 'Recent & Forecast Rain' : 'Precipitation Input'}
                  </div>
                  <div className="kpi-val mono">
                    {stats.rainfall?.mean_total_mm ?? 0} mm
                  </div>
                  <div className="kpi-help">
                    {mode === 'live'
                      ? `Open-Meteo (${stats.rainfall?.window})`
                      : stats.rainfall?.source}
                  </div>
                </div>

                <div className="kpi-box">
                  <div className="kpi-label">
                    {simpleView ? 'Overall Modeled Danger' : 'Peak Hazard Score'}
                  </div>
                  <div className="kpi-val mono" style={{ color: stats.earlyWarning?.triggered ? 'var(--risk-high)' : 'var(--forest-green)' }}>
                    {(stats.probRange?.max * 100).toFixed(0)}% Peak
                  </div>
                  <div className="kpi-help">
                    {stats.overallProbability?.high + stats.overallProbability?.extreme} elevated/high areas ({stats.area?.highRiskAreaKm2} km²)
                  </div>
                </div>

                <div className="kpi-box">
                  <div className="kpi-label">
                    {simpleView ? 'Smart Terrain Detail' : 'Adaptive Mesh Units'}
                  </div>
                  <div className="kpi-val mono">
                    {stats.grid.refinedCells.toLocaleString()} areas
                  </div>
                  <div className="kpi-help">
                    Started with {stats.grid.baseCells.toLocaleString()} coarse squares
                  </div>
                </div>

                <div className="kpi-box">
                  <div className="kpi-label">
                    {simpleView ? 'Update Speed' : 'Execution Time'}
                  </div>
                  <div className="kpi-val mono">
                    {(stats.executionMs / 1000).toFixed(2)}s
                  </div>
                  <div className="kpi-help">
                    {simpleView
                      ? 'Real-time terrain graph physics'
                      : `${stats.grid.graphEdges.toLocaleString()} directed flow edges`}
                  </div>
                </div>
              </div>
            )}

            <div className="map-layout">
              <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                <h3 className="section-heading" style={{ fontSize: '0.96rem' }}>
                  Quick Layer Selector
                </h3>
                {layerCatalog.map((l) => (
                  <button
                    key={l.id}
                    className={activeLayer === l.id ? 'btn-primary' : 'btn-secondary'}
                    style={{ justifyContent: 'flex-start', textAlign: 'left' }}
                    onClick={() => setActiveLayer(l.id)}
                  >
                    <Layers size={14} /> {l.name}
                  </button>
                ))}
                <p className="section-desc" style={{ fontSize: '0.78rem', marginTop: 4 }}>
                  {activeLayerMeta.desc}
                </p>
                <div className="card-sand" style={{ padding: 12, fontSize: '0.76rem' }}>
                  <strong>Research Note:</strong> This tool is a university research prototype. Predicted risk shows where terrain and rain patterns align—it is not an official government warning.
                </div>
              </div>

              <div className="map-frame">
                <MapContainer center={activeRegionObj.center} zoom={activeRegionObj.zoom} minZoom={5} preferCanvas={true}>
                  <MapController regionObj={activeRegionObj} resetToken={resetMapToken} />
                  <TileLayer url={activeBasemap.url} attribution={activeBasemap.attribution} />
                  {filteredGeoJson && (
                    <HazardGeoJsonLayer
                      data={filteredGeoJson}
                      activeLayer={activeLayer}
                      showAdaptiveMesh={showAdaptiveMesh}
                      onSelectCell={handleSelectCell}
                      regionKey={`${region}-${mode}-${stats?.simId}`}
                    />
                  )}
                </MapContainer>
                <div className="map-legend">
                  <div style={{ fontSize: '0.78rem', fontWeight: 700 }}>{activeLayerMeta.name}</div>
                  <div
                    className="legend-gradient"
                    style={{ background: 'linear-gradient(90deg, #22c55e, #eab308, #f97316, #dc2626)' }}
                  />
                  <div className="legend-ticks">
                    <span>Low</span><span>Moderate</span><span>Elevated</span><span>High</span>
                  </div>
                </div>
              </div>
            </div>
          </>
        )}

        {/* 2. LIVE CONDITIONS */}
        {activeNav === 'live' && (
          <>
            <div className="card" style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
              <div>
                <h2 className="section-heading">Live Environmental Conditions — {activeRegionObj.name}</h2>
                <p className="section-desc">
                  Real weather-model analysis and 48-hour forecast fetched directly from Open-Meteo across 9 regional coordinates.
                </p>
              </div>
              <button
                className="btn-primary"
                onClick={() => {
                  setMode('live');
                  runSimulation({ targetRegion: region, targetMode: 'live', forceRefresh: true });
                }}
                disabled={loading}
              >
                <RefreshCw size={14} className={loading ? 'spin' : ''} /> Refresh Live Data
              </button>
            </div>

            {mode !== 'live' ? (
              <div className="card-sand">
                You are currently viewing <strong>{mode.toUpperCase()}</strong> mode. Click <strong>Refresh Live Data</strong> above or select <strong>Live</strong> in the header to load real-time Open-Meteo conditions.
              </div>
            ) : stats?.rainfall && (
              <>
                <div className="kpi-row">
                  <div className="kpi-box">
                    <div className="kpi-label">Latest Hourly Rain</div>
                    <div className="kpi-val mono">{stats.rainfall.latest_rainfall_mm} mm/h</div>
                    <div className="kpi-help">7-day window mean: {stats.rainfall.mean_total_mm} mm</div>
                  </div>
                  <div className="kpi-box">
                    <div className="kpi-label">Estimated Soil Wetness</div>
                    <div className="kpi-val mono">{((stats.rainfall.mean_soil_moisture || 0) * 100).toFixed(1)}%</div>
                    <div className="kpi-help">Open-Meteo 0–7 cm volumetric model</div>
                  </div>
                  <div className="kpi-box">
                    <div className="kpi-label">Model Sampling Points</div>
                    <div className="kpi-val mono">
                      {stats.rainfall.locations_ok} / {(stats.rainfall.locations_ok || 0) + (stats.rainfall.locations_failed || 0)}
                    </div>
                    <div className="kpi-help">Gridded weather-model points (Temp: {stats.rainfall.mean_temp_c}°C)</div>
                  </div>
                  <div className="kpi-box">
                    <div className="kpi-label">Data Freshness</div>
                    <div className="kpi-val" style={{ fontSize: '1rem' }}>
                      {stats.rainfall.freshness === 'fresh' ? 'Fresh (Connected)' : 'Cached'}
                    </div>
                    <div className="kpi-help mono" style={{ fontSize: '0.7rem' }}>
                      Synced: {stats.rainfall.synced_utc}
                    </div>
                  </div>
                </div>

                <div className="grid-2">
                  <div className="card">
                    <h3>7-Day Rainfall Trend (Past 5 Days + 48h Forecast)</h3>
                    {stats.rainfall.daily_series && (
                      <Plot
                        data={[
                          {
                            type: 'bar',
                            x: stats.rainfall.daily_series.map((d) => d.label),
                            y: stats.rainfall.daily_series.map((d) => d.mm),
                            marker: { color: '#438bb8' },
                          },
                        ]}
                        layout={{
                          paper_bgcolor: 'transparent',
                          plot_bgcolor: 'transparent',
                          margin: { l: 45, r: 15, t: 10, b: 40 },
                          yaxis: { title: 'Rainfall (mm/day)' },
                        }}
                        useResizeHandler
                        style={{ width: '100%', height: 280 }}
                        config={{ displaylogo: false, responsive: true }}
                      />
                    )}
                  </div>

                  <div className="card">
                    <h3>Live Verification Metadata &amp; Provenance</h3>
                    <table className="data-table">
                      <tbody>
                        <tr><td>Provider</td><td className="mono">{stats.rainfall.provider}</td></tr>
                        <tr><td>Data Type</td><td>{stats.rainfall.data_type}</td></tr>
                        <tr><td>Data Timestamp</td><td className="mono">{stats.rainfall.data_timestamp}</td></tr>
                        <tr><td>Retrieval Timestamp</td><td className="mono">{stats.rainfall.synced_utc}</td></tr>
                        <tr><td>Next Scheduled Refresh</td><td className="mono">{stats.rainfall.next_refresh_utc}</td></tr>
                        <tr><td>Cache Status</td><td className="mono">{stats.rainfall.cache_status}</td></tr>
                      </tbody>
                    </table>
                  </div>
                </div>
              </>
            )}
          </>
        )}

        {/* 3. RISK MAPS */}
        {activeNav === 'maps' && (
          <>
            <div className="card" style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
              <div>
                <h2 className="section-heading">Interactive Risk Maps — {activeRegionObj.name}</h2>
                <p className="section-desc">{activeLayerMeta.desc}</p>
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                <button className="btn-secondary" onClick={() => setSideBySide((s) => !s)}>
                  {sideBySide ? 'Single Map View' : 'Compare Flood vs Landslide'}
                </button>
                <button className="btn-secondary" onClick={() => setResetMapToken((t) => t + 1)}>
                  <Compass size={14} /> Reset Map View
                </button>
                <button className="btn-secondary" onClick={handleExportGeoJson}>
                  <Download size={14} /> GeoJSON
                </button>
                <button className="btn-secondary" onClick={handleExportCsv}>
                  <Download size={14} /> CSV
                </button>
                <button className="btn-secondary" onClick={handleExportMetadata}>
                  <Download size={14} /> Metadata
                </button>
              </div>
            </div>

            {stats && stats.overallProbability?.high + stats.overallProbability?.extreme === 0 && (
              <div className="card-soft-blue">
                <strong>No high-risk areas detected:</strong> Under current {mode} conditions ({stats.rainfall?.mean_total_mm} mm), the model has not identified elevated or high-risk zones in {activeRegionObj.name}.
              </div>
            )}

            <div className="map-layout">
              <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                <strong style={{ fontSize: '0.86rem' }}>Map Layers</strong>
                {layerCatalog.map((l) => (
                  <button
                    key={l.id}
                    className={activeLayer === l.id ? 'btn-primary' : 'btn-secondary'}
                    style={{ justifyContent: 'flex-start' }}
                    onClick={() => {
                      setSideBySide(false);
                      setActiveLayer(l.id);
                    }}
                  >
                    {l.name}
                  </button>
                ))}

                <div className="slider-field" style={{ marginTop: 6 }}>
                  <div className="slider-head">
                    <span>{simpleView ? 'Hide Low-Risk Areas Below' : 'Min Probability Filter'}</span>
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

                <label style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.82rem', cursor: 'pointer' }}>
                  <span>{simpleView ? 'Show Smart Zoomed Boxes' : 'Highlight Refined L1/L2 Mesh'}</span>
                  <input type="checkbox" checked={showAdaptiveMesh} onChange={(e) => setShowAdaptiveMesh(e.target.checked)} />
                </label>

                <label style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.82rem', cursor: 'pointer' }}>
                  <span>Show Recorded Past Disasters</span>
                  <input type="checkbox" checked={showHistoricalEvents} onChange={(e) => setShowHistoricalEvents(e.target.checked)} />
                </label>

                <strong style={{ fontSize: '0.82rem', marginTop: 6 }}>Basemap Style</strong>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  {BASEMAPS.map((b) => (
                    <button
                      key={b.id}
                      className={basemap === b.id ? 'btn-primary' : 'btn-secondary'}
                      style={{ padding: '5px 9px', fontSize: '0.75rem' }}
                      onClick={() => setBasemap(b.id)}
                    >
                      {b.name}
                    </button>
                  ))}
                </div>
              </div>

              {sideBySide ? (
                <div className="grid-2">
                  {['flood', 'landslide'].map((layerKey) => (
                    <div key={layerKey} className="map-frame">
                      <MapContainer center={activeRegionObj.center} zoom={activeRegionObj.zoom} minZoom={5} preferCanvas={true}>
                        <MapController regionObj={activeRegionObj} resetToken={resetMapToken} />
                        <TileLayer url={activeBasemap.url} attribution={activeBasemap.attribution} />
                        {filteredGeoJson && (
                          <HazardGeoJsonLayer
                            data={filteredGeoJson}
                            activeLayer={layerKey}
                            showAdaptiveMesh={showAdaptiveMesh}
                            onSelectCell={handleSelectCell}
                            regionKey={`${region}-${mode}-${layerKey}-${stats?.simId}`}
                          />
                        )}
                      </MapContainer>
                      <div className="map-legend">
                        <strong style={{ fontSize: '0.78rem' }}>
                          {layerKey === 'flood' ? 'Flood Risk Map' : 'Landslide Risk Map'}
                        </strong>
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="map-frame">
                  <MapContainer center={activeRegionObj.center} zoom={activeRegionObj.zoom} minZoom={5} preferCanvas={true}>
                    <MapController regionObj={activeRegionObj} resetToken={resetMapToken} />
                    <TileLayer url={activeBasemap.url} attribution={activeBasemap.attribution} />
                    {filteredGeoJson && (
                      <HazardGeoJsonLayer
                        data={filteredGeoJson}
                        activeLayer={activeLayer}
                        showAdaptiveMesh={showAdaptiveMesh}
                        onSelectCell={handleSelectCell}
                        regionKey={`${region}-${mode}-${stats?.simId}`}
                      />
                    )}
                    {showHistoricalEvents &&
                      eventsData.events.map((ev, idx) => (
                        <CircleMarker
                          key={`${ev.lat}-${ev.lon}-${idx}`}
                          center={[ev.lat, ev.lon]}
                          radius={4.5}
                          pathOptions={{
                            color: '#23332f',
                            weight: 1,
                            fillColor: ev.type.includes('landslide') ? '#ea580c' : '#438bb8',
                            fillOpacity: 0.9,
                          }}
                        >
                          <Popup>
                            <strong>Recorded Event: {ev.location}</strong> ({ev.year})<br />
                            Type: {ev.type}
                          </Popup>
                        </CircleMarker>
                      ))}
                  </MapContainer>

                  <div className="map-legend">
                    <div style={{ fontSize: '0.78rem', fontWeight: 700 }}>{activeLayerMeta.name}</div>
                    <div
                      className="legend-gradient"
                      style={{ background: 'linear-gradient(90deg, #22c55e, #eab308, #f97316, #dc2626)' }}
                    />
                    <div className="legend-ticks">
                      <span>Low</span><span>Moderate</span><span>Elevated</span><span>High</span>
                    </div>
                  </div>

                  {selectedCell && (
                    <div className="node-drawer">
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <strong>Area #{selectedCell.cell_id} (Detail Lv {selectedCell.level})</strong>
                        <button
                          onClick={() => setSelectedCell(null)}
                          style={{ border: 'none', background: 'transparent', cursor: 'pointer', fontSize: '1rem' }}
                        >
                          ✕
                        </button>
                      </div>
                      <div className="node-grid">
                        <div className="node-stat"><span>Elevation</span><strong>{selectedCell.elev} m</strong></div>
                        <div className="node-stat"><span>Slope</span><strong>{selectedCell.slope}°</strong></div>
                        <div className="node-stat"><span>Flood Score</span><strong>{selectedCell.flood}</strong></div>
                        <div className="node-stat"><span>Landslide Score</span><strong>{selectedCell.landslide}</strong></div>
                        <div className="node-stat"><span>Physics Score</span><strong>{selectedCell.physics_score ?? selectedCell.probability}</strong></div>
                        <div className="node-stat"><span>XGBoost Score</span><strong>{selectedCell.ml_score ?? 'N/A'}</strong></div>
                        <div className="node-stat"><span>Final Combined</span><strong>{selectedCell.probability}</strong></div>
                        <div className="node-stat">
                          <span>Danger Level</span>
                          <span className={`risk-badge ${selectedCell.risk_level}`}>{selectedCell.risk_level}</span>
                        </div>
                      </div>
                      <div style={{ fontSize: '0.68rem', color: 'var(--text-secondary)', marginTop: 6 }}>
                        Weighting: {selectedCell.hybrid_weight || '100% Physics'} · Wetness: {selectedCell.memory}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          </>
        )}

        {/* 4. 3D TERRAIN */}
        {activeNav === '3d' && (
          <ThreeDValleySimulation
            surface3d={surface3d}
            regionName={activeRegionObj.name}
            stats={stats}
            activeLayer={activeLayer}
            onChangeLayer={setActiveLayer}
            selectedCell={selectedCell}
            simpleView={simpleView}
          />
        )}

        {/* 5. HOW WATER FLOWS (TERRAIN GRAPH) */}
        {activeNav === 'flow' && (
          <>
            <div className="card-soft-blue">
              <h2 className="section-heading">How Water Flows — Directed Terrain Graph</h2>
              <p className="section-desc">
                {simpleView
                  ? 'Rainwater always travels downhill from higher squares to lower squares. Click any square on the map to see which higher squares feed water into it (green) and where it flows next (red).'
                  : `Directed hydrological graph G = (V, E) with ${stats?.grid?.graphNodes?.toLocaleString()} nodes and ${stats?.grid?.graphEdges?.toLocaleString()} downhill edges (mean out-degree ${stats?.grid?.meanOutDegree}).`}
              </p>
            </div>

            <div className="map-layout">
              <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <h3 style={{ margin: 0, fontSize: '0.95rem' }}>Selected Node Connections</h3>
                {!nodeNeighbors ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <p className="section-desc" style={{ fontSize: '0.82rem' }}>
                      Click any terrain square on the map to inspect its upstream sources and downstream outlets.
                    </p>
                    {flowCorridors.length > 0 && (
                      <button
                        className="btn-secondary"
                        onClick={() => {
                          const targetId = flowCorridors[0].to_id;
                          const feat = geoData?.features?.find((f) => f.properties?.cell_id === targetId);
                          if (feat) handleSelectCell(feat.properties);
                        }}
                      >
                        Inspect High-Flow Node #{flowCorridors[0].to_id}
                      </button>
                    )}
                  </div>
                ) : (
                  <>
                    <div className="node-stat">
                      <span>Selected Node #{nodeNeighbors.node.cell_id}</span>
                      <strong>{nodeNeighbors.node.elev} m elevation · Slope {nodeNeighbors.node.slope}°</strong>
                    </div>
                    <div>
                      <strong style={{ fontSize: '0.78rem', color: '#16a34a' }}>
                        Upstream Neighbors ({nodeNeighbors.upstream.length})
                      </strong>
                      <div style={{ fontSize: '0.76rem', color: 'var(--text-secondary)', marginTop: 4 }}>
                        {nodeNeighbors.upstream.length === 0
                          ? 'Ridgeline / local peak (no upstream inputs)'
                          : nodeNeighbors.upstream.slice(0, 4).map((u) => `#${u.cell_id} (${u.elev}m)`).join(', ')}
                      </div>
                    </div>
                    <div>
                      <strong style={{ fontSize: '0.78rem', color: '#dc2626' }}>
                        Downstream Neighbors ({nodeNeighbors.downstream.length})
                      </strong>
                      <div style={{ fontSize: '0.76rem', color: 'var(--text-secondary)', marginTop: 4 }}>
                        {nodeNeighbors.downstream.length === 0
                          ? 'Drainage outlet / valley floor'
                          : nodeNeighbors.downstream.slice(0, 4).map((d) => `#${d.cell_id} (${d.elev}m)`).join(', ')}
                      </div>
                    </div>
                  </>
                )}

                {stats?.timeline && (
                  <div style={{ marginTop: 8 }}>
                    <strong style={{ fontSize: '0.82rem' }}>
                      {simpleView ? 'Ground Wetness History' : 'Rainfall Memory & Hazard Timeline'}
                    </strong>
                    <p className="section-desc" style={{ fontSize: '0.75rem', marginBottom: 6 }}>
                      The ground remembers earlier rain. Even when rain stops, the soil may remain wet.
                    </p>
                    <Plot
                      data={[
                        {
                          type: 'bar',
                          name: 'Rain (mm)',
                          x: stats.timeline.map((t) => `T${t.step}`),
                          y: stats.timeline.map((t) => t.mean_rain_mm),
                          marker: { color: '#438bb8' },
                        },
                        {
                          type: 'scatter',
                          mode: 'lines',
                          name: 'P95 Risk',
                          yaxis: 'y2',
                          x: stats.timeline.map((t) => `T${t.step}`),
                          y: stats.timeline.map((t) => t.p95_prob),
                          line: { color: '#ea580c', width: 2 },
                        },
                      ]}
                      layout={{
                        paper_bgcolor: 'transparent',
                        plot_bgcolor: 'transparent',
                        margin: { l: 34, r: 34, t: 8, b: 28 },
                        yaxis: { title: 'mm' },
                        yaxis2: { overlaying: 'y', side: 'right', range: [0, 1] },
                        showlegend: false,
                      }}
                      useResizeHandler
                      style={{ width: '100%', height: 190 }}
                      config={{ displaylogo: false, responsive: true }}
                    />
                  </div>
                )}
              </div>

              <div className="map-frame">
                <MapContainer center={activeRegionObj.center} zoom={activeRegionObj.zoom} minZoom={5} preferCanvas={true}>
                  <MapController regionObj={activeRegionObj} resetToken={resetMapToken} />
                  <TileLayer url={activeBasemap.url} attribution={activeBasemap.attribution} />
                  {filteredGeoJson && (
                    <HazardGeoJsonLayer
                      data={filteredGeoJson}
                      activeLayer="flood"
                      showAdaptiveMesh={false}
                      onSelectCell={handleSelectCell}
                      regionKey={`flow-${region}-${stats?.simId}`}
                    />
                  )}
                  <FlowCorridorsLayer
                    corridors={flowCorridors}
                    selectedCell={selectedCell}
                    neighbors={nodeNeighbors}
                  />
                </MapContainer>
              </div>
            </div>
          </>
        )}

        {/* 6. SMART TERRAIN DETAIL (ADAPTIVE REFINEMENT) */}
        {activeNav === 'refine' && stats && (
          <>
            <div className="card-soft-blue">
              <h2 className="section-heading">Smart Terrain Detail — Adaptive Grid Refinement</h2>
              <p className="section-desc">
                {simpleView
                  ? 'Instead of wasting computer power everywhere, the system automatically splits dangerous areas into 4 smaller squares (and splits them again if still dangerous) while keeping safe areas simple.'
                  : `Module 112 (Claim 5 & Claim 8): Cells exceeding threshold Tₕ = ${stats.refineThreshold} undergo quadtree subdivision, re-sample finer DEM slope/elevation, rebuild G_refined, and re-evaluate localized flood & landslide hazards.`}
              </p>
            </div>

            <div className="kpi-row">
              <div className="kpi-box">
                <div className="kpi-label">Original Coarse Grid</div>
                <div className="kpi-val mono">{stats.grid.baseCells.toLocaleString()}</div>
                <div className="kpi-help">Base resolution: {(stats.baseResM / 1000).toFixed(1)} km</div>
              </div>
              <div className="kpi-box">
                <div className="kpi-label">High-Risk Cells Split</div>
                <div className="kpi-val mono">{stats.grid.refinement.cells_split.toLocaleString()}</div>
                <div className="kpi-help">Refinement passes: {stats.grid.refinement.refinement_passes}</div>
              </div>
              <div className="kpi-box">
                <div className="kpi-label">Final Adaptive Grid</div>
                <div className="kpi-val mono">{stats.grid.refinedCells.toLocaleString()}</div>
                <div className="kpi-help">
                  {Object.entries(stats.grid.refinement.level_breakdown)
                    .map(([k, v]) => `${k}: ${v}`)
                    .join(' · ')}
                </div>
              </div>
              <div className="kpi-box">
                <div className="kpi-label">Threshold Used</div>
                <div className="kpi-val mono">{stats.grid.refinement.threshold_used}</div>
                <div className="kpi-help">Lower-risk cells kept coarse</div>
              </div>
            </div>

            <div className="grid-2">
              <div className="map-frame">
                <MapContainer center={activeRegionObj.center} zoom={activeRegionObj.zoom} minZoom={5} preferCanvas={true}>
                  <MapController regionObj={activeRegionObj} resetToken={resetMapToken} />
                  <TileLayer url={activeBasemap.url} attribution={activeBasemap.attribution} />
                  {filteredGeoJson && (
                    <HazardGeoJsonLayer
                      data={filteredGeoJson}
                      activeLayer="probability"
                      showAdaptiveMesh={false}
                      onlyCoarse={true}
                      regionKey={`coarse-${region}-${stats.simId}`}
                    />
                  )}
                </MapContainer>
                <div className="map-legend">
                  <strong>Before: Coarse Base Grid ({stats.grid.baseCells.toLocaleString()} cells)</strong>
                </div>
              </div>

              <div className="map-frame">
                <MapContainer center={activeRegionObj.center} zoom={activeRegionObj.zoom} minZoom={5} preferCanvas={true}>
                  <MapController regionObj={activeRegionObj} resetToken={resetMapToken} />
                  <TileLayer url={activeBasemap.url} attribution={activeBasemap.attribution} />
                  {filteredGeoJson && (
                    <HazardGeoJsonLayer
                      data={filteredGeoJson}
                      activeLayer="probability"
                      showAdaptiveMesh={true}
                      onlyCoarse={false}
                      regionKey={`refined-${region}-${stats.simId}`}
                    />
                  )}
                </MapContainer>
                <div className="map-legend">
                  <strong>After: Adaptive Refined Grid ({stats.grid.refinedCells.toLocaleString()} cells)</strong>
                </div>
              </div>
            </div>
          </>
        )}

        {/* 7. SCENARIO LAB (PATENT FIG. 7) */}
        {activeNav === 'scenarios' && (
          <>
            <div className="card">
              <h2 className="section-heading">Scenario Lab — What-If Rainfall Testing (Patent Fig. 7)</h2>
              <p className="section-desc">
                Test hypothetical rainfall scenarios independently without changing Live Monitoring data. Illustrative presets are test inputs, not official disaster thresholds.
              </p>

              <div className="grid-3" style={{ marginTop: 14 }}>
                <div className="slider-field">
                  <div className="slider-head">
                    <span>Custom Rain Intensity</span>
                    <strong>{rainInput} mm/day</strong>
                  </div>
                  <input type="range" min="0" max="400" step="5" value={rainInput} onChange={(e) => setRainInput(Number(e.target.value))} />
                </div>
                <div className="slider-field">
                  <div className="slider-head">
                    <span>Duration</span>
                    <strong>{durationDays} days</strong>
                  </div>
                  <input type="range" min="1" max="21" step="1" value={durationDays} onChange={(e) => setDurationDays(Number(e.target.value))} />
                </div>
                <div className="slider-field">
                  <div className="slider-head">
                    <span>Initial Soil Wetness &amp; Threshold</span>
                    <strong>{Math.round(initialSat * 100)}% / {refineThresh.toFixed(2)}</strong>
                  </div>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <input type="range" min="0" max="0.8" step="0.05" value={initialSat} onChange={(e) => setInitialSat(Number(e.target.value))} />
                    <input type="range" min="0.25" max="0.75" step="0.02" value={refineThresh} onChange={(e) => setRefineThresh(Number(e.target.value))} />
                  </div>
                </div>
              </div>

              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 14 }}>
                <button
                  className="btn-secondary"
                  onClick={() => {
                    setMode('dynamic');
                    setRainInput(30);
                    runSimulation({ targetMode: 'dynamic', targetRain: 30 });
                  }}
                >
                  Normal Rain (30 mm/day)
                </button>
                <button
                  className="btn-secondary"
                  onClick={() => {
                    setMode('dynamic');
                    setRainInput(120);
                    runSimulation({ targetMode: 'dynamic', targetRain: 120 });
                  }}
                >
                  Heavy Rain (120 mm/day)
                </button>
                <button
                  className="btn-primary"
                  onClick={() => {
                    setMode('dynamic');
                    setRainInput(240);
                    runSimulation({ targetMode: 'dynamic', targetRain: 240 });
                  }}
                >
                  <Sparkles size={14} /> Extreme Rain (240 mm/day)
                </button>
                <button
                  className="btn-secondary"
                  onClick={() => {
                    setMode('dynamic');
                    runSimulation({ targetMode: 'dynamic', targetRain: rainInput });
                  }}
                >
                  Run Custom Scenario
                </button>
              </div>
            </div>

            {stats?.scenarios && (
              <>
                <div className="card">
                  <h3>Area-Weighted Scenario Comparison ({activeRegionObj.name})</h3>
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Scenario</th>
                        <th>Mean Hazard</th>
                        <th>Max Hazard</th>
                        <th>High-Risk Area (km²)</th>
                        <th>High/Extreme Cells</th>
                        <th>Grid Size (Refined)</th>
                        <th>Soil Saturation</th>
                        <th>Compute Time</th>
                      </tr>
                    </thead>
                    <tbody>
                      {['normal', 'heavy', 'extreme'].map((k) => {
                        const s = stats.scenarios[k];
                        return (
                          <tr key={k}>
                            <td style={{ fontWeight: 700, textTransform: 'capitalize' }}>{k} Rainfall</td>
                            <td className="mono">{s.meanProb.toFixed(3)}</td>
                            <td className="mono">{s.maxProb.toFixed(3)}</td>
                            <td className="mono">{s.highRiskAreaKm2} km²</td>
                            <td className="mono">{s.riskCounts.high + s.riskCounts.extreme}</td>
                            <td className="mono">{s.totalCells.toLocaleString()}</td>
                            <td className="mono">{s.meanSaturation}</td>
                            <td className="mono">{s.computeMs} ms</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                <div className="grid-2">
                  <div className="card">
                    <h3>High-Risk Area Expansion (km²)</h3>
                    <Plot
                      data={[
                        {
                          type: 'bar',
                          x: ['Normal', 'Heavy', 'Extreme'],
                          y: [
                            stats.scenarios.normal.highRiskAreaKm2,
                            stats.scenarios.heavy.highRiskAreaKm2,
                            stats.scenarios.extreme.highRiskAreaKm2,
                          ],
                          marker: { color: ['#16a34a', '#ca8a04', '#dc2626'] },
                        },
                      ]}
                      layout={{
                        paper_bgcolor: 'transparent',
                        plot_bgcolor: 'transparent',
                        margin: { l: 52, r: 16, t: 12, b: 36 },
                        yaxis: { title: 'km²' },
                      }}
                      useResizeHandler
                      style={{ width: '100%', height: 270 }}
                      config={{ displaylogo: false, responsive: true }}
                    />
                  </div>
                  <div className="card">
                    <h3>Adaptive Cell Refinement Growth</h3>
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
                          marker: { color: '#a8c3b0' },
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
                          marker: { color: '#438bb8' },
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
                          marker: { color: '#285c4d' },
                        },
                      ]}
                      layout={{
                        barmode: 'stack',
                        paper_bgcolor: 'transparent',
                        plot_bgcolor: 'transparent',
                        margin: { l: 52, r: 16, t: 12, b: 36 },
                      }}
                      useResizeHandler
                      style={{ width: '100%', height: 270 }}
                      config={{ displaylogo: false, responsive: true }}
                    />
                  </div>
                </div>
              </>
            )}
          </>
        )}

        {/* 8. HISTORICAL EVENTS */}
        {activeNav === 'historical' && (
          <>
            <div className="card">
              <h2 className="section-heading">Historical Replay &amp; Recorded Disaster Archive</h2>
              <p className="section-desc">
                Replay archived CHIRPS daily rainfall (<strong>Supported Archive: August 1–30, 2018</strong>) and compare modeled hazards against {eventsData.count} recorded disaster locations in {activeRegionObj.name} (from {eventsData.total_dataset_rows} total India records).
              </p>
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 12, marginTop: 12 }}>
                <label style={{ fontSize: '0.82rem' }}>
                  Start Date:{' '}
                  <input
                    type="date"
                    min="2018-08-01"
                    max="2018-08-30"
                    value={histStart}
                    onChange={(e) => setHistStart(e.target.value)}
                  />
                </label>
                <label style={{ fontSize: '0.82rem' }}>
                  End Date:{' '}
                  <input
                    type="date"
                    min="2018-08-01"
                    max="2018-08-30"
                    value={histEnd}
                    onChange={(e) => setHistEnd(e.target.value)}
                  />
                </label>
                <button
                  className="btn-primary"
                  onClick={() => {
                    setMode('historical');
                    runSimulation({
                      targetMode: 'historical',
                      targetStart: histStart,
                      targetEnd: histEnd,
                    });
                  }}
                >
                  Replay Historical Window
                </button>
              </div>
            </div>

            <div className="card">
              <h3>Recorded Historical Events in {activeRegionObj.name}</h3>
              <div style={{ maxHeight: 360, overflowY: 'auto' }}>
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Year</th>
                      <th>Type</th>
                      <th>Location</th>
                      <th>Coordinates</th>
                    </tr>
                  </thead>
                  <tbody>
                    {eventsData.events.slice(0, 40).map((ev, i) => (
                      <tr key={i}>
                        <td className="mono">{ev.year}</td>
                        <td style={{ textTransform: 'capitalize' }}>{ev.type}</td>
                        <td>{ev.location}</td>
                        <td className="mono">{ev.lat}, {ev.lon}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </>
        )}

        {/* 9. RESEARCH & VALIDATION */}
        {activeNav === 'research' && stats && (
          <>
            <div className="grid-2">
              <div className="card">
                <h3>Hazard Probability Distribution &amp; CDF ([0119])</h3>
                <Plot
                  data={[
                    {
                      type: 'bar',
                      name: 'Spatial Units',
                      x: stats.distribution.bin_edges.slice(0, -1),
                      y: stats.distribution.counts,
                      marker: { color: '#285c4d' },
                    },
                    {
                      type: 'scatter',
                      mode: 'lines+markers',
                      name: 'Cumulative (CDF)',
                      yaxis: 'y2',
                      x: stats.distribution.bin_edges.slice(0, -1),
                      y: stats.distribution.cdf,
                      line: { color: '#438bb8', width: 2.5 },
                    },
                  ]}
                  layout={{
                    paper_bgcolor: 'transparent',
                    plot_bgcolor: 'transparent',
                    margin: { l: 45, r: 45, t: 10, b: 36 },
                    xaxis: { title: 'Hazard Score' },
                    yaxis: { title: 'Cell Count' },
                    yaxis2: { overlaying: 'y', side: 'right', range: [0, 1] },
                  }}
                  useResizeHandler
                  style={{ width: '100%', height: 270 }}
                  config={{ displaylogo: false, responsive: true }}
                />
              </div>

              <div className="card">
                <h3>Machine Learning &amp; Physics Operating Mode</h3>
                <p className="section-desc" style={{ fontSize: '0.82rem', marginBottom: 10 }}>
                  <strong>Active Engine:</strong> {stats.operatingMode || mlStatus?.active_engine}
                  {stats.mlActive && (
                    <span> · Mean XGBoost Score: <strong className="mono">{stats.mlMeanScore}</strong> (70% Physics / 30% XGBoost)</span>
                  )}
                </p>
                {mlStatus?.reason && (
                  <div className="card-sand" style={{ fontSize: '0.8rem', marginBottom: 10 }}>
                    <strong>Honest Disclosure:</strong> {mlStatus.reason}
                  </div>
                )}
                <p className="section-desc" style={{ fontSize: '0.8rem' }}>
                  <strong>Equations:</strong>
                  <br />• Rainfall Memory: <code className="mono">M(t) = 0.72 · M(t−1) + R(t)</code>
                  <br />• Downhill Graph Flow: <code className="mono">F_ij = k_i · (e_i − e_j)</code>
                  <br />• Composite Risk: <code className="mono">0.55 · Flood + 0.45 · Landslide + 0.18 · (Flood × Landslide)</code>
                </p>
                <button className="btn-primary" style={{ marginTop: 12 }} onClick={handleExportPlots} disabled={plotsLoading}>
                  <Download size={14} /> {plotsLoading ? 'Generating PNGs...' : 'Export Publication PNG Plots'}
                </button>
              </div>
            </div>

            {plots && plots.length > 0 && (
              <div className="grid-3">
                {plots.map((p) => (
                  <img key={p} src={apiUrl(`${p}?t=${Date.now()}`)} alt="Generated hazard map" style={{ width: '100%', borderRadius: 10, border: '1px solid var(--border-color)' }} />
                ))}
              </div>
            )}
          </>
        )}

        {/* 10. ABOUT & HELP */}
        {activeNav === 'about' && (
          <div className="card" style={{ maxWidth: 920 }}>
            <h2 className="section-heading">About TerrainTwin Studio</h2>
            <p className="section-desc" style={{ marginBottom: 14 }}>
              Developed at Vellore Institute of Technology (VIT) based on Indian Patent Application 202641065384 (Publication IN202641065384 A1, not yet a granted patent).
            </p>
            <h3>How to Use (Guided Demonstration)</h3>
            <ol style={{ color: 'var(--text-primary)', fontSize: '0.88rem', lineHeight: 1.7 }}>
              <li><strong>Choose a Region:</strong> Pick Uttarakhand, Western Ghats, or Assam at the top.</li>
              <li><strong>Check Live Conditions:</strong> Click <em>Live Conditions</em> to inspect real Open-Meteo rainfall and soil moisture.</li>
              <li><strong>Explore Risk Maps &amp; 3D Terrain:</strong> Switch between Flood, Landslide, and Combined Danger levels.</li>
              <li><strong>See How Water Flows:</strong> Click any area to trace uphill water sources and downhill drainage paths.</li>
              <li><strong>Compare Scenarios:</strong> Use <em>Scenario Lab</em> to see how heavy or extreme rain expands high-risk areas and triggers <em>Smart Terrain Detail</em>.</li>
            </ol>
            <div className="card-sand" style={{ marginTop: 12, fontSize: '0.84rem' }}>
              <strong>Predicted Risk vs. Confirmed Disasters:</strong> Colored hazard zones show modeled susceptibility under simulated rainfall and terrain slope. Blue/orange dots show actual recorded historical disaster locations from the India archive. This system is a research prototype and should not be used alone for emergency evacuation decisions.
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
