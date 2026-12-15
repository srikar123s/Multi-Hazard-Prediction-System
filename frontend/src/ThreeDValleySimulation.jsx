import { useEffect, useMemo, useState } from 'react';
import createPlotlyComponent from 'react-plotly.js/factory';
import Plotly from 'plotly.js-dist-min';
import {
  Activity,
  AlertTriangle,
  Droplets,
  Mountain,
  Pause,
  Play,
  RotateCcw,
} from 'lucide-react';

const Plot = createPlotlyComponent(Plotly);

const OVERLAY_META = {
  probability: { label: 'Hazard Probability (608)', colorscale: 'YlOrRd' },
  flood: { label: 'Flood Risk (602)', colorscale: 'YlGnBu' },
  landslide: { label: 'Landslide Stress (604)', colorscale: 'YlOrBr' },
  risk: { label: 'Composite Hazard (606)', colorscale: 'Hot' },
  elevation: { label: 'Natural Terrain Relief', colorscale: 'Earth' },
};

const CAMERAS = {
  iso: { eye: { x: 1.55, y: -1.55, z: 1.05 } },
  valley: { eye: { x: 0.95, y: -1.95, z: 0.55 } },
  top: { eye: { x: 0.01, y: -0.01, z: 2.35 } },
};

function mapLayerKey(activeLayer) {
  if (activeLayer === 'flood') return 'flood';
  if (activeLayer === 'landslide') return 'landslide';
  if (activeLayer === 'risk') return 'risk';
  return 'probability';
}

export default function ThreeDValleySimulation({
  surface3d,
  regionName,
  stats,
  activeLayer,
  onChangeLayer,
  selectedCell,
}) {
  const [simProgress, setSimProgress] = useState(1.0); // 0 -> 1 storm timeline
  const [isPlaying, setIsPlaying] = useState(true);
  const [zScale, setZScale] = useState(1.4);
  const [surgeMultiplier, setSurgeMultiplier] = useState(1.0);
  const [showFloodWater, setShowFloodWater] = useState(true);
  const [showLandslideBursts, setShowLandslideBursts] = useState(true);
  const [cameraKey, setCameraKey] = useState('iso');
  const [localOverlay, setLocalOverlay] = useState('sync');

  const effectiveOverlay =
    localOverlay === 'sync' ? mapLayerKey(activeLayer) : localOverlay;
  const overlayMeta = OVERLAY_META[effectiveOverlay] || OVERLAY_META.probability;

  // Smooth single-pass storm progression that rests cleanly at 100% peak
  useEffect(() => {
    if (!isPlaying) return undefined;
    const timer = setInterval(() => {
      setSimProgress((prev) => {
        const next = prev + 0.05;
        if (next >= 1.0) {
          setIsPlaying(false);
          return 1.0;
        }
        return next;
      });
    }, 160);
    return () => clearInterval(timer);
  }, [isPlaying]);

  const { traces, simSummary } = useMemo(() => {
    if (!surface3d || !surface3d.elevation) {
      return { traces: null, simSummary: null };
    }

    const size = surface3d.size;
    const elevMat = surface3d.elevation;
    const floodMat = surface3d.flood || surface3d.probability;
    const landMat = surface3d.landslide || surface3d.probability;
    const compMat = surface3d.composite || surface3d.probability;
    const probMat = surface3d.probability;
    const slopeMat = surface3d.slope_norm;
    const flowMat = surface3d.flow_norm;

    const sourceField =
      effectiveOverlay === 'flood'
        ? floodMat
        : effectiveOverlay === 'landslide'
        ? landMat
        : effectiveOverlay === 'risk'
        ? compMat
        : probMat;

    const elevRange = Math.max(100, surface3d.elev_max - surface3d.elev_min);
    const wave = Math.min(1.0, Math.max(0.05, simProgress));

    // Temporal color surface + rising flood water + active landslide markers
    const surfaceColor = [];
    const waterZ = [];
    const slideX = [];
    const slideY = [];
    const slideZ = [];
    const slideText = [];

    let floodedNodes = 0;
    let slideZones = 0;
    let peakActive = 0;

    for (let r = 0; r < size; r++) {
      const cRow = [];
      const wRow = [];
      for (let c = 0; c < size; c++) {
        const e = elevMat[r][c];
        if (e === null || e === undefined) {
          cRow.push(null);
          wRow.push(null);
          continue;
        }

        const fVal = Math.min(1, (floodMat[r][c] || 0) * surgeMultiplier * (0.25 + 0.75 * wave));
        const lVal = Math.min(1, (landMat[r][c] || 0) * surgeMultiplier * (0.15 + 0.85 * Math.pow(wave, 1.15)));
        const rawVal = sourceField[r][c] || 0;
        const dynamicVal =
          effectiveOverlay === 'elevation'
            ? e
            : Math.min(1, rawVal * surgeMultiplier * (0.2 + 0.8 * wave));

        if (effectiveOverlay !== 'elevation' && dynamicVal > peakActive) {
          peakActive = dynamicVal;
        }
        cRow.push(dynamicVal);

        // Dynamic rising floodwater sheet in valleys & high-flow channels
        const flowBoost = flowMat ? flowMat[r][c] || 0 : 0.3;
        if (showFloodWater && (fVal >= 0.34 || (fVal >= 0.22 && flowBoost >= 0.45))) {
          const depth = (0.015 + 0.045 * fVal) * elevRange;
          wRow.push(e + depth);
          floodedNodes += 1;
        } else {
          wRow.push(null);
        }

        // Dynamic landslide burst points on steep high-stress slopes
        const sNorm = slopeMat ? slopeMat[r][c] || 0 : 0.2;
        if (showLandslideBursts && lVal >= 0.48 && sNorm >= 0.18 && (r + c) % 2 === 0) {
          slideX.push(surface3d.x_km[c]);
          slideY.push(surface3d.y_km[r]);
          slideZ.push(e + elevRange * 0.025);
          slideText.push(`Landslide Stress: ${lVal.toFixed(2)}<br>Elev: ${Math.round(e)}m`);
          slideZones += 1;
        }
      }
      surfaceColor.push(cRow);
      waterZ.push(wRow);
    }

    const builtTraces = [
      {
        type: 'surface',
        name: 'Terrain',
        x: surface3d.x_km,
        y: surface3d.y_km,
        z: elevMat,
        surfacecolor: surfaceColor,
        colorscale: overlayMeta.colorscale,
        cmin: effectiveOverlay === 'elevation' ? surface3d.elev_min : 0,
        cmax: effectiveOverlay === 'elevation' ? surface3d.elev_max : 1,
        showscale: true,
        colorbar: {
          title: { text: overlayMeta.label, font: { color: '#9ca3af', size: 10 } },
          tickfont: { color: '#9ca3af', size: 10 },
          thickness: 12,
          len: 0.68,
        },
        lighting: { ambient: 0.65, diffuse: 0.78, specular: 0.22, roughness: 0.7 },
        hovertemplate:
          'East: %{x} km<br>North: %{y} km<br>Elev: %{z} m<br>Value: %{surfacecolor:.3f}<extra></extra>',
      },
    ];

    if (showFloodWater && floodedNodes > 0) {
      builtTraces.push({
        type: 'surface',
        name: 'Floodwater Surge',
        x: surface3d.x_km,
        y: surface3d.y_km,
        z: waterZ,
        surfacecolor: waterZ.map((row) => row.map((v) => (v === null ? null : 1))),
        colorscale: [
          [0, 'rgba(56, 189, 248, 0.72)'],
          [1, 'rgba(45, 212, 191, 0.85)'],
        ],
        showscale: false,
        opacity: 0.72,
        hoverinfo: 'skip',
      });
    }

    if (showLandslideBursts && slideX.length > 0) {
      builtTraces.push({
        type: 'scatter3d',
        mode: 'markers',
        name: 'Active Landslide Zones',
        x: slideX,
        y: slideY,
        z: slideZ,
        text: slideText,
        hovertemplate: '%{text}<extra></extra>',
        marker: {
          size: 4.5,
          color: '#f43f5e',
          opacity: 0.9,
          line: { color: '#fde047', width: 1 },
        },
      });
    }

    // Highlight selected GIS node in 3D space if present
    if (selectedCell && Number.isFinite(selectedCell.elev)) {
      const midX = surface3d.x_km[Math.floor(size / 2)];
      const midY = surface3d.y_km[Math.floor(size / 2)];
      builtTraces.push({
        type: 'scatter3d',
        mode: 'markers+text',
        name: `Node #${selectedCell.cell_id}`,
        x: [midX],
        y: [midY],
        z: [selectedCell.elev + elevRange * 0.08],
        text: [`Node #${selectedCell.cell_id}`],
        textposition: 'top center',
        textfont: { color: '#2dd4bf', size: 11 },
        marker: { size: 6, color: '#2dd4bf', symbol: 'diamond' },
      });
    }

    return {
      traces: builtTraces,
      simSummary: {
        floodedNodes,
        slideZones,
        peakActive,
        phaseLabel:
          wave < 0.35
            ? 'Initial Saturation'
            : wave < 0.72
            ? 'Downhill Graph Propagation'
            : 'Peak Multi-Hazard Surge',
      },
    };
  }, [
    surface3d,
    effectiveOverlay,
    overlayMeta,
    simProgress,
    surgeMultiplier,
    showFloodWater,
    showLandslideBursts,
    selectedCell,
  ]);

  if (!surface3d || !traces) {
    return (
      <div className="panel-scroll">
        <div className="card-box">
          <h3>3D Real-DEM Multi-Hazard Simulation</h3>
          <p style={{ color: 'var(--text-secondary)', fontSize: '0.84rem' }}>
            Run a simulation to stream the regional DEM elevation matrix and animated 3D flood/landslide layers.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="panel-scroll" style={{ padding: 12, gap: 10 }}>
      {/* Unified 3D Simulation Control Strip */}
      <div
        className="card-box"
        style={{
          padding: '10px 14px',
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <button
            className="primary-run-btn"
            style={{ padding: '6px 12px' }}
            onClick={() => {
              if (!isPlaying && simProgress >= 0.99) {
                setSimProgress(0.1);
              }
              setIsPlaying((p) => !p);
            }}
          >
            {isPlaying ? <Pause size={14} /> : <Play size={14} />}
            {isPlaying ? 'Pause' : 'Simulate'}
          </button>
          <button
            className="mini-btn"
            style={{ padding: '6px 9px', display: 'inline-flex', alignItems: 'center', gap: 4 }}
            onClick={() => {
              setSimProgress(0.1);
              setIsPlaying(true);
            }}
          >
            <RotateCcw size={13} /> Replay
          </button>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 185 }}>
            <span style={{ fontSize: '0.73rem', color: 'var(--text-secondary)' }}>Storm Time</span>
            <input
              type="range"
              min="0.08"
              max="1.0"
              step="0.02"
              value={simProgress}
              onChange={(e) => {
                setIsPlaying(false);
                setSimProgress(Number(e.target.value));
              }}
              style={{ width: 95 }}
            />
            <span className="mono" style={{ fontSize: '0.73rem', color: 'var(--accent-teal)' }}>
              {Math.round(simProgress * 100)}%
            </span>
          </div>
        </div>

        {/* Synchronized Overlay Buttons */}
        <div className="seg-control">
          {[
            { id: 'probability', label: 'Prob', icon: Activity },
            { id: 'flood', label: 'Flood', icon: Droplets },
            { id: 'landslide', label: 'Slide', icon: Mountain },
            { id: 'risk', label: 'Composite', icon: AlertTriangle },
            { id: 'elevation', label: 'Relief', icon: Mountain },
          ].map((btn) => (
            <button
              key={btn.id}
              className={`seg-btn ${effectiveOverlay === btn.id ? 'active' : ''}`}
              onClick={() => {
                if (btn.id === 'elevation') {
                  setLocalOverlay('elevation');
                } else {
                  setLocalOverlay('sync');
                  onChangeLayer(btn.id);
                }
              }}
            >
              {btn.label}
            </button>
          ))}
        </div>

        {/* Camera & Physics Controls */}
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10, fontSize: '0.73rem' }}>
          <div className="seg-control">
            {[
              { id: 'iso', label: 'Iso' },
              { id: 'valley', label: 'Valley' },
              { id: 'top', label: 'Top' },
            ].map((cam) => (
              <button
                key={cam.id}
                className={`seg-btn ${cameraKey === cam.id ? 'active' : ''}`}
                onClick={() => setCameraKey(cam.id)}
              >
                {cam.label}
              </button>
            ))}
          </div>

          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, color: 'var(--text-secondary)' }}>
            Z <input type="range" min="0.6" max="2.6" step="0.1" value={zScale} onChange={(e) => setZScale(Number(e.target.value))} style={{ width: 65 }} />
            <span className="mono">{zScale.toFixed(1)}×</span>
          </label>

          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, color: 'var(--text-secondary)' }}>
            Surge <input type="range" min="0.5" max="2.0" step="0.1" value={surgeMultiplier} onChange={(e) => setSurgeMultiplier(Number(e.target.value))} style={{ width: 65 }} />
            <span className="mono">{surgeMultiplier.toFixed(1)}×</span>
          </label>

          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer', color: 'var(--text-secondary)' }}>
            <input type="checkbox" checked={showFloodWater} onChange={(e) => setShowFloodWater(e.target.checked)} />
            Flood Plane
          </label>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer', color: 'var(--text-secondary)' }}>
            <input type="checkbox" checked={showLandslideBursts} onChange={(e) => setShowLandslideBursts(e.target.checked)} />
            Slide Bursts
          </label>
        </div>
      </div>

      {/* Live 3D Simulation Telemetry Strip */}
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '6px 12px',
          borderRadius: 8,
          background: 'var(--bg-elevated)',
          border: '1px solid var(--border-hairline)',
          fontSize: '0.74rem',
          color: 'var(--text-secondary)',
        }}
      >
        <span>
          Phase: <strong style={{ color: 'var(--accent-teal)' }}>{simSummary?.phaseLabel}</strong> ·{' '}
          {regionName} DEM (<span className="mono">{Math.round(surface3d.elev_min)}m – {Math.round(surface3d.elev_max)}m</span>)
        </span>
        <div style={{ display: 'flex', gap: 16 }} className="mono">
          <span>Inundated Valley Mesh: <strong style={{ color: '#38bdf8' }}>{simSummary?.floodedNodes}</strong></span>
          <span>Active Slide Bursts: <strong style={{ color: '#f43f5e' }}>{simSummary?.slideZones}</strong></span>
          <span>Graph Nodes: <strong>{stats?.grid?.graphNodes?.toLocaleString()}</strong></span>
        </div>
      </div>

      {/* 3D WebGL Viewport */}
      <div className="card-box" style={{ flex: 1, minHeight: 470, padding: 4, position: 'relative' }}>
        <Plot
          data={traces}
          layout={{
            autosize: true,
            uirevision: `${regionName}-${cameraKey}`,
            paper_bgcolor: '#0c1018',
            plot_bgcolor: '#0c1018',
            margin: { l: 0, r: 0, t: 0, b: 0 },
            showlegend: true,
            legend: {
              x: 0.01,
              y: 0.99,
              bgcolor: 'rgba(16, 20, 30, 0.78)',
              font: { color: '#d1d5db', size: 10 },
            },
            scene: {
              xaxis: { title: { text: 'East (km)', font: { color: '#9ca3af', size: 10 } }, gridcolor: '#1f2937', color: '#9ca3af' },
              yaxis: { title: { text: 'North (km)', font: { color: '#9ca3af', size: 10 } }, gridcolor: '#1f2937', color: '#9ca3af' },
              zaxis: { title: { text: 'Elev (m)', font: { color: '#9ca3af', size: 10 } }, gridcolor: '#1f2937', color: '#9ca3af' },
              aspectmode: 'manual',
              aspectratio: { x: 1.35, y: 1.25, z: 0.42 * zScale },
              camera: CAMERAS[cameraKey] || CAMERAS.iso,
            },
          }}
          useResizeHandler
          style={{ width: '100%', height: '100%', minHeight: 465 }}
          config={{ displaylogo: false, responsive: true }}
        />
      </div>
    </div>
  );
}
