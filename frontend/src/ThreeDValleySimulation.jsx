import { useEffect, useMemo, useState } from 'react';
import createPlotlyComponent from 'react-plotly.js/factory';
import Plotly from 'plotly.js-dist-min';
import { Pause, Play, RotateCcw } from 'lucide-react';

const Plot = createPlotlyComponent(Plotly);

const OVERLAY_META = {
  probability: { label: 'Combined Danger Score', colorscale: 'YlOrRd' },
  flood: { label: 'Flood Risk Index', colorscale: 'Blues' },
  landslide: { label: 'Landslide Susceptibility', colorscale: 'YlOrBr' },
  risk: { label: 'Composite Hazard Index', colorscale: 'YlOrRd' },
  elevation: { label: 'Terrain Elevation (m)', colorscale: 'Earth' },
};

const CAMERAS = {
  iso: { eye: { x: 1.55, y: -1.55, z: 1.05 } },
  valley: { eye: { x: 0.95, y: -1.95, z: 0.58 } },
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
  simpleView,
}) {
  const [simProgress, setSimProgress] = useState(1.0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [zScale, setZScale] = useState(1.3);
  const [showFloodOverlay, setShowFloodOverlay] = useState(true);
  const [showSlideMarkers, setShowSlideMarkers] = useState(true);
  const [cameraKey, setCameraKey] = useState('iso');
  const [cameraNonce, setCameraNonce] = useState(0);
  const [localOverlay, setLocalOverlay] = useState('sync');

  const effectiveOverlay =
    localOverlay === 'sync' ? mapLayerKey(activeLayer) : localOverlay;
  const overlayMeta = OVERLAY_META[effectiveOverlay] || OVERLAY_META.probability;

  useEffect(() => {
    if (!isPlaying) return undefined;
    const timer = setInterval(() => {
      setSimProgress((prev) => {
        const next = prev + 0.06;
        if (next >= 1.0) {
          setIsPlaying(false);
          return 1.0;
        }
        return next;
      });
    }, 170);
    return () => clearInterval(timer);
  }, [isPlaying]);

  const { traces, summary } = useMemo(() => {
    if (!surface3d || !surface3d.elevation) {
      return { traces: null, summary: null };
    }

    const size = surface3d.size;
    const elevMat = surface3d.elevation;
    const floodMat = surface3d.flood || surface3d.probability;
    const landMat = surface3d.landslide || surface3d.probability;
    const compMat = surface3d.composite || surface3d.probability;
    const probMat = surface3d.probability;
    const slopeMat = surface3d.slope_norm;

    const sourceField =
      effectiveOverlay === 'flood'
        ? floodMat
        : effectiveOverlay === 'landslide'
        ? landMat
        : effectiveOverlay === 'risk'
        ? compMat
        : probMat;

    const elevRange = Math.max(100, surface3d.elev_max - surface3d.elev_min);
    const wave = Math.min(1.0, Math.max(0.1, simProgress));

    const surfaceColor = [];
    const floodX = [];
    const floodY = [];
    const floodZ = [];
    const slideX = [];
    const slideY = [];
    const slideZ = [];

    for (let r = 0; r < size; r++) {
      const cRow = [];
      for (let c = 0; c < size; c++) {
        const e = elevMat[r][c];
        if (e === null || e === undefined) {
          cRow.push(null);
          continue;
        }

        const fVal = (floodMat[r][c] || 0) * wave;
        const lVal = (landMat[r][c] || 0) * wave;
        const val =
          effectiveOverlay === 'elevation'
            ? e
            : Math.min(1, (sourceField[r][c] || 0) * wave);

        cRow.push(val);

        if (showFloodOverlay && fVal >= 0.45 && (r + c) % 2 === 0) {
          floodX.push(surface3d.x_km[c]);
          floodY.push(surface3d.y_km[r]);
          floodZ.push(e + elevRange * 0.012);
        }

        const sNorm = slopeMat ? slopeMat[r][c] || 0 : 0.2;
        if (showSlideMarkers && lVal >= 0.48 && sNorm >= 0.18 && (r + c) % 2 === 1) {
          slideX.push(surface3d.x_km[c]);
          slideY.push(surface3d.y_km[r]);
          slideZ.push(e + elevRange * 0.018);
        }
      }
      surfaceColor.push(cRow);
    }

    const built = [
      {
        type: 'surface',
        name: 'Terrain Surface',
        x: surface3d.x_km,
        y: surface3d.y_km,
        z: elevMat,
        surfacecolor: surfaceColor,
        colorscale: overlayMeta.colorscale,
        reversescale: effectiveOverlay === 'flood',
        cmin: effectiveOverlay === 'elevation' ? surface3d.elev_min : 0,
        cmax: effectiveOverlay === 'elevation' ? surface3d.elev_max : 1,
        colorbar: {
          title: { text: overlayMeta.label, font: { color: '#23332f', size: 11 } },
          tickfont: { color: '#64748b', size: 10 },
          thickness: 14,
          len: 0.72,
        },
        lighting: { ambient: 0.7, diffuse: 0.75, specular: 0.15, roughness: 0.75 },
        hovertemplate:
          'East: %{x} km<br>North: %{y} km<br>Elevation: %{z} m<br>Value: %{surfacecolor:.3f}<extra></extra>',
      },
    ];

    if (showFloodOverlay && floodX.length > 0) {
      built.push({
        type: 'scatter3d',
        mode: 'markers',
        name: simpleView ? 'High Flood Risk Areas' : 'Elevated Flood Index (≥0.45)',
        x: floodX,
        y: floodY,
        z: floodZ,
        marker: { size: 3.5, color: '#438bb8', opacity: 0.85 },
      });
    }

    if (showSlideMarkers && slideX.length > 0) {
      built.push({
        type: 'scatter3d',
        mode: 'markers',
        name: simpleView ? 'High Landslide Risk Slopes' : 'Elevated Landslide Susceptibility (≥0.48)',
        x: slideX,
        y: slideY,
        z: slideZ,
        marker: { size: 4, color: '#ea580c', opacity: 0.9 },
      });
    }

    if (selectedCell && Number.isFinite(selectedCell.elev)) {
      const midX = surface3d.x_km[Math.floor(size / 2)];
      const midY = surface3d.y_km[Math.floor(size / 2)];
      built.push({
        type: 'scatter3d',
        mode: 'markers+text',
        name: `Selected Area #${selectedCell.cell_id}`,
        x: [midX],
        y: [midY],
        z: [selectedCell.elev + elevRange * 0.08],
        text: [`#${selectedCell.cell_id}`],
        textposition: 'top center',
        marker: { size: 6, color: '#285c4d', symbol: 'diamond' },
      });
    }

    return {
      traces: built,
      summary: {
        floodCount: floodX.length,
        slideCount: slideX.length,
        phase:
          wave < 0.35
            ? 'Early Rainfall'
            : wave < 0.75
            ? 'Water Flowing Downhill'
            : 'Peak Simulation State',
      },
    };
  }, [
    surface3d,
    effectiveOverlay,
    overlayMeta,
    simProgress,
    showFloodOverlay,
    showSlideMarkers,
    selectedCell,
    simpleView,
  ]);

  if (!surface3d || !traces) {
    return (
      <div className="card">
        <h3 className="section-heading">3D Terrain View</h3>
        <p className="section-desc">Loading real elevation terrain for the selected region...</p>
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div
        className="card"
        style={{
          padding: '12px 16px',
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <button
            className="btn-primary"
            onClick={() => {
              if (!isPlaying && simProgress >= 0.99) setSimProgress(0.1);
              setIsPlaying((p) => !p);
            }}
          >
            {isPlaying ? <Pause size={14} /> : <Play size={14} />}
            {isPlaying ? 'Pause' : 'Play Timeline'}
          </button>
          <button
            className="btn-secondary"
            onClick={() => {
              setSimProgress(0.1);
              setIsPlaying(true);
            }}
          >
            <RotateCcw size={13} /> Restart
          </button>
          <div style={{ display: 'flex', alignItems: 'center', gap: 7, marginLeft: 4 }}>
            <span style={{ fontSize: '0.78rem', color: 'var(--text-secondary)' }}>Step</span>
            <input
              type="range"
              min="0.1"
              max="1.0"
              step="0.05"
              value={simProgress}
              onChange={(e) => {
                setIsPlaying(false);
                setSimProgress(Number(e.target.value));
              }}
              style={{ width: 95 }}
            />
            <span className="mono" style={{ fontSize: '0.78rem', fontWeight: 600 }}>
              {Math.round(simProgress * 100)}%
            </span>
          </div>
        </div>

        <div className="region-select-group">
          {[
            { id: 'probability', label: simpleView ? 'Combined Risk' : 'Probability' },
            { id: 'flood', label: 'Flood' },
            { id: 'landslide', label: 'Landslide' },
            { id: 'elevation', label: 'Elevation' },
          ].map((btn) => (
            <button
              key={btn.id}
              className={`seg-pill ${effectiveOverlay === btn.id ? 'active' : ''}`}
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

        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10, fontSize: '0.78rem' }}>
          <button
            className="btn-secondary"
            onClick={() => {
              setCameraKey('iso');
              setCameraNonce((n) => n + 1);
            }}
          >
            Reset Camera
          </button>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            Height <input type="range" min="0.6" max="2.4" step="0.1" value={zScale} onChange={(e) => setZScale(Number(e.target.value))} style={{ width: 65 }} />
            <span className="mono">{zScale.toFixed(1)}×</span>
          </label>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer' }}>
            <input type="checkbox" checked={showFloodOverlay} onChange={(e) => setShowFloodOverlay(e.target.checked)} />
            Flood Markers
          </label>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer' }}>
            <input type="checkbox" checked={showSlideMarkers} onChange={(e) => setShowSlideMarkers(e.target.checked)} />
            Landslide Markers
          </label>
        </div>
      </div>

      <div className="card-soft-blue" style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', gap: 12, fontSize: '0.82rem' }}>
        <span>
          <strong>{regionName} Real DEM Terrain</strong> · Elevation:{' '}
          <span className="mono">{Math.round(surface3d.elev_min)}m – {Math.round(surface3d.elev_max)}m</span> · Stage:{' '}
          <strong>{summary?.phase}</strong>
        </span>
        <span className="mono">
          Flood markers: {summary?.floodCount} · Landslide markers: {summary?.slideCount} · Graph nodes: {stats?.grid?.graphNodes?.toLocaleString()}
        </span>
      </div>

      <div className="card" style={{ padding: 8, height: 540 }}>
        <Plot
          data={traces}
          layout={{
            autosize: true,
            uirevision: `${regionName}-${cameraKey}-${cameraNonce}`,
            paper_bgcolor: '#ffffff',
            plot_bgcolor: '#f6f8f5',
            margin: { l: 0, r: 0, t: 0, b: 0 },
            showlegend: true,
            legend: { x: 0.01, y: 0.99, bgcolor: 'rgba(255,255,255,0.9)', font: { color: '#23332f', size: 11 } },
            scene: {
              xaxis: { title: { text: 'East (km)', font: { color: '#64748b', size: 11 } }, gridcolor: '#dce5df', color: '#64748b' },
              yaxis: { title: { text: 'North (km)', font: { color: '#64748b', size: 11 } }, gridcolor: '#dce5df', color: '#64748b' },
              zaxis: { title: { text: 'Elevation (m)', font: { color: '#64748b', size: 11 } }, gridcolor: '#dce5df', color: '#64748b' },
              aspectmode: 'manual',
              aspectratio: { x: 1.35, y: 1.25, z: 0.42 * zScale },
              camera: CAMERAS[cameraKey] || CAMERAS.iso,
            },
          }}
          useResizeHandler
          style={{ width: '100%', height: '520px' }}
          config={{ displaylogo: false, responsive: true }}
        />
      </div>
    </div>
  );
}
