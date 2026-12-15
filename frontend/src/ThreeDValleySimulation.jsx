import { useMemo, useState } from 'react';
import createPlotlyComponent from 'react-plotly.js/factory';
import Plotly from 'plotly.js-dist-min';
import { Mountain, Droplets, Activity, AlertTriangle } from 'lucide-react';

const Plot = createPlotlyComponent(Plotly);

const OVERLAY_OPTIONS = [
  { id: 'probability', name: 'Hazard Probability', icon: Activity, colorscale: 'YlOrRd' },
  { id: 'flood', name: 'Flood Risk', icon: Droplets, colorscale: 'Blues' },
  { id: 'landslide', name: 'Landslide Stress', icon: Mountain, colorscale: 'Oranges' },
  { id: 'composite', name: 'Composite Hazard', icon: AlertTriangle, colorscale: 'Hot' },
];

export default function ThreeDValleySimulation({ surface3d, regionName, stats }) {
  const [overlay, setOverlay] = useState('probability');
  const [zScale, setZScale] = useState(1.4);
  const [rainBoost, setRainBoost] = useState(1.0);

  const selectedMeta = OVERLAY_OPTIONS.find((o) => o.id === overlay) || OVERLAY_OPTIONS[0];

  const plotData = useMemo(() => {
    if (!surface3d || !surface3d.elevation) return null;

    const rawSurface = surface3d[overlay] || surface3d.probability;
    const scaledSurface = rawSurface.map((row) =>
      row.map((val) => {
        if (val === null || val === undefined) return null;
        return Math.min(1.0, Math.max(0.0, val * rainBoost));
      })
    );

    return [
      {
        type: 'surface',
        x: surface3d.x_km,
        y: surface3d.y_km,
        z: surface3d.elevation,
        surfacecolor: scaledSurface,
        colorscale: selectedMeta.colorscale,
        cmin: 0,
        cmax: 1,
        colorbar: {
          title: { text: selectedMeta.name, font: { color: '#cbd5e1', size: 11 } },
          tickfont: { color: '#94a3b8', size: 10 },
          thickness: 14,
          len: 0.72,
        },
        lighting: {
          ambient: 0.62,
          diffuse: 0.75,
          specular: 0.25,
          roughness: 0.65,
        },
        contours: {
          z: {
            show: true,
            usecolormap: false,
            highlightcolor: '#38bdf8',
            project: { z: false },
          },
        },
        hovertemplate:
          'X: %{x} km<br>Y: %{y} km<br>Elevation: %{z} m<br>Hazard: %{surfacecolor:.3f}<extra></extra>',
      },
    ];
  }, [surface3d, overlay, rainBoost, selectedMeta]);

  if (!surface3d || !plotData) {
    return (
      <div className="scroll-pane">
        <div className="chart-card">
          <h3>3D Digital Twin Terrain ({regionName})</h3>
          <p style={{ color: '#94a3b8', fontSize: '0.85rem' }}>
            Run a simulation to generate the real-DEM 3D terrain mesh and hazard surface.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="scroll-pane">
      <div
        className="chart-card"
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '12px',
        }}
      >
        <div>
          <h3 style={{ margin: 0 }}>
            Real-DEM 3D Terrain Surface — {regionName}
          </h3>
          <div style={{ fontSize: '0.76rem', color: '#94a3b8', marginTop: 3 }}>
            Elevation range: <span className="mono">{Math.round(surface3d.elev_min)}m</span> –{' '}
            <span className="mono">{Math.round(surface3d.elev_max)}m</span> · Grid:{' '}
            <span className="mono">{surface3d.size}×{surface3d.size}</span> real DEM mesh ·{' '}
            Graph nodes: <span className="mono">{stats?.grid?.graphNodes?.toLocaleString() || '—'}</span>
          </div>
        </div>

        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '12px' }}>
          <div style={{ display: 'flex', gap: '6px' }}>
            {OVERLAY_OPTIONS.map((opt) => {
              const Icon = opt.icon;
              return (
                <button
                  key={opt.id}
                  onClick={() => setOverlay(opt.id)}
                  className={`pill-btn ${overlay === opt.id ? 'active' : ''}`}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: 5, padding: '6px 10px' }}
                >
                  <Icon size={13} />
                  {opt.name}
                </button>
              );
            })}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: '0.75rem', color: '#cbd5e1' }}>
            <span>Z-Scale</span>
            <input
              type="range"
              min="0.5"
              max="3.0"
              step="0.1"
              value={zScale}
              onChange={(e) => setZScale(Number(e.target.value))}
              style={{ width: 85 }}
            />
            <span className="mono">{zScale.toFixed(1)}×</span>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: '0.75rem', color: '#cbd5e1' }}>
            <span>Surge</span>
            <input
              type="range"
              min="0.5"
              max="2.2"
              step="0.1"
              value={rainBoost}
              onChange={(e) => setRainBoost(Number(e.target.value))}
              style={{ width: 85 }}
            />
            <span className="mono">{rainBoost.toFixed(1)}×</span>
          </div>
        </div>
      </div>

      <div className="chart-card" style={{ flex: 1, minHeight: 540, padding: 8 }}>
        <Plot
          data={plotData}
          layout={{
            autosize: true,
            paper_bgcolor: '#0b1220',
            plot_bgcolor: '#0b1220',
            margin: { l: 0, r: 0, t: 10, b: 0 },
            scene: {
              xaxis: {
                title: { text: 'East (km)', font: { color: '#94a3b8', size: 11 } },
                gridcolor: '#1e293b',
                color: '#94a3b8',
              },
              yaxis: {
                title: { text: 'North (km)', font: { color: '#94a3b8', size: 11 } },
                gridcolor: '#1e293b',
                color: '#94a3b8',
              },
              zaxis: {
                title: { text: 'Elevation (m)', font: { color: '#94a3b8', size: 11 } },
                gridcolor: '#1e293b',
                color: '#94a3b8',
              },
              aspectmode: 'manual',
              aspectratio: { x: 1.35, y: 1.25, z: 0.42 * zScale },
              camera: {
                eye: { x: 1.55, y: -1.55, z: 1.05 },
              },
            },
          }}
          useResizeHandler
          style={{ width: '100%', height: '540px' }}
          config={{ displaylogo: false, responsive: true }}
        />
      </div>
    </div>
  );
}
