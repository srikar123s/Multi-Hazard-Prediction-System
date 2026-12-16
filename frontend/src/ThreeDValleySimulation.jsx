/**
 * ThreeDValleySimulation — Photorealistic Digital-Twin 3D terrain viewer.
 *
 * Visual design: satellite-style green/brown terrain, translucent blue flood
 * water surface, red-orange landslide patches, procedural city buildings,
 * animated rain particles, damage-hotspot beacons, sky background.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import createPlotlyComponent from 'react-plotly.js/factory';
import Plotly from 'plotly.js-dist-min';
import {
  Pause, Play, RotateCcw, Eye, Layers, Mountain, Wind,
  Droplets, AlertTriangle, Building2, CloudRain,
} from 'lucide-react';

const Plot = createPlotlyComponent(Plotly);

// ─────────────────────────────────────────────────────────────────────────────
// Terrain colorscale: satellite/natural look
//   low elevation  → deep green forest
//   mid elevation  → olive / scrub
//   high elevation → brown rocky
//   peak           → near-grey bare rock
// ─────────────────────────────────────────────────────────────────────────────
const TERRAIN_COLORSCALE = [
  [0.00, '#1a3a1a'],  // dark valley forest
  [0.08, '#2d5a1b'],  // dense forest
  [0.18, '#3d7a28'],  // mid-slope forest
  [0.30, '#4e8c2f'],  // lighter green
  [0.42, '#6aaa35'],  // open meadow
  [0.52, '#8db84a'],  // grass/scrub transition
  [0.62, '#b8a060'],  // dry scrub / upper slope
  [0.72, '#9e7a44'],  // brown rocky soil
  [0.82, '#7a5a32'],  // dark brown
  [0.90, '#5c3d1f'],  // bare rock brown
  [0.96, '#8c7060'],  // grey-brown summit
  [1.00, '#a09080'],  // pale summit rock
];

// Flood water: deep translucent blue
const FLOOD_COLORSCALE = [
  [0.0, 'rgba(30,80,180,0)'],
  [0.3, 'rgba(30,100,200,0.45)'],
  [0.6, 'rgba(20,80,190,0.65)'],
  [1.0, 'rgba(10,50,160,0.80)'],
];

// Overlay colorscales for the data-layer mode
const OVERLAY_META = {
  natural:   { label: 'Natural Terrain',          cs: TERRAIN_COLORSCALE },
  flood:     { label: 'Flood Risk Index',          cs: [[0,'#e8f4fd'],[0.3,'#5baee0'],[0.65,'#1565c0'],[1,'#0d2b5e']] },
  landslide: { label: 'Landslide Susceptibility',  cs: [[0,'#fff3e0'],[0.3,'#ff9800'],[0.65,'#e64a19'],[1,'#4e1500']] },
  probability:{ label: 'Combined Hazard Score',    cs: [[0,'#1b5e20'],[0.25,'#f9a825'],[0.55,'#e53935'],[0.80,'#880e4f'],[1,'#2d0030']] },
  elevation: { label: 'Raw Elevation',             cs: TERRAIN_COLORSCALE },
};

// Camera presets
const CAMERAS = {
  city:    { eye: { x: 1.60, y: -1.60, z: 0.80 }, center: { x: 0, y: 0, z: -0.1 } },
  valley:  { eye: { x: 0.60, y: -2.20, z: 0.52 }, center: { x: 0, y: 0, z: -0.15 } },
  peak:    { eye: { x: 1.20, y: -1.00, z: 1.60 }, center: { x: 0, y: 0, z:  0.0  } },
  top:     { eye: { x: 0.01, y: -0.01, z: 2.50 }, center: { x: 0, y: 0, z:  0.0  } },
  oblique: { eye: { x: 2.20, y:  0.60, z: 0.85 }, center: { x: 0, y: 0, z: -0.1  } },
};

// Simulation phases
const PHASES = [
  { max: 0.18, icon: '☀️', label: 'Dry Baseline',      color: '#78909c', desc: 'Pre-storm conditions' },
  { max: 0.38, icon: '🌧️', label: 'Rainfall Onset',    color: '#1565c0', desc: 'Precipitation beginning' },
  { max: 0.60, icon: '⛈️', label: 'Active Runoff',      color: '#1976d2', desc: 'Channels filling, saturation rising' },
  { max: 0.80, icon: '🔴', label: 'Peak Flood & Slide', color: '#c62828', desc: 'Maximum hazard extent' },
  { max: 1.01, icon: '📉', label: 'Recession',          color: '#6a1515', desc: 'Runoff declining, damage set' },
];
function getPhase(w) { return PHASES.find(p => w <= p.max) || PHASES[PHASES.length-1]; }

function easeInOut(t) {
  return t < 0.5 ? 4*t*t*t : 1 - Math.pow(-2*t+2,3)/2;
}

// ─────────────────────────────────────────────────────────────────────────────
// Procedural building mesh generator
// Produces a single mesh3d trace with many boxes for the urban area.
// Buildings appear only on low-slope, low-elevation cells.
// ─────────────────────────────────────────────────────────────────────────────
function buildCityMesh(surface3d, wave) {
  if (!surface3d) return null;
  const { size, x_km, y_km, elevation: elevMat, slope_norm: slopeMat,
          flood: floodMat, probability: probMat } = surface3d;
  if (!slopeMat) return null;

  const elevRange  = surface3d.elev_max - surface3d.elev_min;
  const elevMin    = surface3d.elev_min;

  const xs = [], ys = [], zs = [];
  const ix = [], iy = [], iz = [];
  let vi = 0; // vertex index

  const STEP = 2; // sample every 2nd cell to keep vertex count manageable

  for (let r = 0; r < size; r += STEP) {
    for (let c = 0; c < size; c += STEP) {
      const e = elevMat[r][c];
      if (e === null || e === undefined) continue;

      const slope  = slopeMat[r][c] || 0;
      const flood  = (floodMat  ? floodMat[r][c]  || 0 : 0) * wave;
      const prob   = (probMat   ? probMat[r][c]   || 0 : 0) * wave;
      const elevNorm = (e - elevMin) / Math.max(elevRange, 1);

      // Only place buildings on:
      // - Low slope (< 0.28) → relatively flat ground
      // - Below 70% of elevation range → not on mountain peaks
      // - Not heavily flooded
      if (slope > 0.28 || elevNorm > 0.70 || flood > 0.72) continue;

      // Building height: varies 0.5–4× a base unit, denser in lower areas
      // Higher-risk buildings get taller (taller = more exposed)
      const baseH   = elevRange * 0.008 * (0.5 + Math.random() * 1.5);
      const bx      = x_km[c];
      const by      = y_km[r];
      const bw      = (x_km[1] - x_km[0]) * 0.65; // 65% of grid cell width
      const bd      = (y_km[1] - y_km[0]) * 0.65;

      // 8 corners of a box
      const x0 = bx - bw/2, x1 = bx + bw/2;
      const y0 = by - bd/2, y1 = by + bd/2;
      const z0 = e,          z1 = e + baseH;

      xs.push(x0,x1,x1,x0, x0,x1,x1,x0);
      ys.push(y0,y0,y1,y1, y0,y0,y1,y1);
      zs.push(z0,z0,z0,z0, z1,z1,z1,z1);

      // 12 triangles (6 faces × 2)
      const b = vi;
      // Bottom face
      ix.push(b+0,b+1,b+2); iy.push(b+0,b+2,b+3); iz.push(b+0,b+0,b+0);
      // Top face
      ix.push(b+4,b+5,b+6); iy.push(b+4,b+6,b+7); iz.push(b+0,b+0,b+0);
      // Front
      ix.push(b+0,b+1,b+5); iy.push(b+0,b+5,b+4); iz.push(b+0,b+0,b+0);
      // Back
      ix.push(b+2,b+3,b+7); iy.push(b+2,b+7,b+6); iz.push(b+0,b+0,b+0);
      // Left
      ix.push(b+0,b+3,b+7); iy.push(b+0,b+7,b+4); iz.push(b+0,b+0,b+0);
      // Right
      ix.push(b+1,b+2,b+6); iy.push(b+1,b+6,b+5); iz.push(b+0,b+0,b+0);

      vi += 8;
    }
  }

  if (xs.length === 0) return null;

  // Flatten i/j/k
  const flatI = [], flatJ = [], flatK = [];
  for (let t = 0; t < ix.length; t++) {
    flatI.push(ix[t]); flatJ.push(iy[t]); flatK.push(iz[t]);
  }

  return {
    type: 'mesh3d',
    name: 'Urban / Settlement',
    x: xs, y: ys, z: zs,
    i: flatI, j: flatJ, k: flatK,
    color: '#d8d0c8',
    opacity: 0.92,
    flatshading: true,
    lighting: { ambient: 0.80, diffuse: 0.70, specular: 0.10, roughness: 0.80 },
    lightposition: { x: 2000, y: -1500, z: 3000 },
    hoverinfo: 'skip',
    showlegend: true,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Flood water surface:
// A second `surface` trace sitting slightly above terrain, masked to flood cells
// ─────────────────────────────────────────────────────────────────────────────
function buildFloodSurface(surface3d, wave) {
  if (!surface3d) return null;
  const { size, x_km, y_km, elevation: elevMat, flood: floodMat } = surface3d;
  if (!floodMat) return null;

  const elevRange = surface3d.elev_max - surface3d.elev_min;
  const waterZ    = [];
  const waterC    = []; // color value = flood intensity

  for (let r = 0; r < size; r++) {
    const zRow = [], cRow = [];
    for (let c = 0; c < size; c++) {
      const e = elevMat[r][c];
      const f = (floodMat[r][c] || 0) * wave;
      if (e === null || e === undefined || f < 0.25) {
        zRow.push(null); cRow.push(null);
      } else {
        // Water surface sits 1.5% of elevation range above terrain
        zRow.push(e + elevRange * 0.015);
        cRow.push(f);
      }
    }
    waterZ.push(zRow);
    waterC.push(cRow);
  }

  return {
    type: 'surface',
    name: '🌊 Flood Water',
    x: x_km, y: y_km,
    z: waterZ,
    surfacecolor: waterC,
    colorscale: [
      [0.0, 'rgba(30,100,220,0.0)'],
      [0.3, 'rgba(30,100,220,0.35)'],
      [0.6, 'rgba(20,70,200,0.60)'],
      [1.0, 'rgba(10,40,170,0.80)'],
    ],
    cmin: 0, cmax: 1,
    showscale: false,
    opacity: 1,
    lighting: { ambient: 0.9, diffuse: 0.6, specular: 0.5, roughness: 0.1, fresnel: 0.8 },
    lightposition: { x: 2000, y: -1500, z: 3000 },
    connectgaps: false,
    hovertemplate: 'Flood water<br>Elev: %{z:.0f} m<br>Flood intensity: %{surfacecolor:.2f}<extra></extra>',
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Landslide patches: orange-red surface mask on steep slope cells
// ─────────────────────────────────────────────────────────────────────────────
function buildLandslideSurface(surface3d, wave) {
  if (!surface3d) return null;
  const { size, x_km, y_km, elevation: elevMat,
          landslide: landMat, slope_norm: slopeMat } = surface3d;
  if (!landMat || !slopeMat) return null;

  const slideZ = [], slideC = [];
  const elevRange = surface3d.elev_max - surface3d.elev_min;

  for (let r = 0; r < size; r++) {
    const zRow = [], cRow = [];
    for (let c = 0; c < size; c++) {
      const e    = elevMat[r][c];
      const lVal = (landMat[r][c]  || 0) * wave;
      const sVal = slopeMat[r][c] || 0;
      if (e === null || e === undefined || lVal < 0.35 || sVal < 0.15) {
        zRow.push(null); cRow.push(null);
      } else {
        zRow.push(e + elevRange * 0.008);
        cRow.push(lVal);
      }
    }
    slideZ.push(zRow);
    slideC.push(cRow);
  }

  return {
    type: 'surface',
    name: '🏔️ Landslide Zone',
    x: x_km, y: y_km,
    z: slideZ,
    surfacecolor: slideC,
    colorscale: [
      [0.0, 'rgba(255,160,0,0.0)'],
      [0.35,'rgba(255,100,0,0.55)'],
      [0.65,'rgba(220,40,0,0.70)'],
      [1.0, 'rgba(150,0,0,0.85)'],
    ],
    cmin: 0, cmax: 1,
    showscale: false,
    opacity: 1,
    lighting: { ambient: 0.8, diffuse: 0.6, specular: 0.1, roughness: 0.9 },
    connectgaps: false,
    hovertemplate: 'Landslide zone<br>Susceptibility: %{surfacecolor:.2f}<extra></extra>',
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Damage hotspot beacons:
// Tall thin vertical lines (scatter3d line mode) with glowing tops
// at the highest combined-risk cells. Each tower height ∝ risk.
// ─────────────────────────────────────────────────────────────────────────────
function buildHotspotBeacons(surface3d, wave) {
  if (!surface3d) return null;
  const { size, x_km, y_km, elevation: elevMat, probability: probMat } = surface3d;
  if (!probMat) return null;

  const elevRange = surface3d.elev_max - surface3d.elev_min;

  // Collect all high-risk cells
  const cells = [];
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      const e = elevMat[r][c];
      const p = (probMat[r][c] || 0) * wave;
      if (e !== null && e !== undefined && p >= 0.60) {
        cells.push({ x: x_km[c], y: y_km[r], z: e, p });
      }
    }
  }
  if (cells.length === 0) return null;

  // Keep top 30 by risk
  cells.sort((a, b) => b.p - a.p);
  const top = cells.slice(0, 30);

  // Build vertical line segments: base → top → null (line breaks)
  const bx = [], by = [], bz = [];
  const colors = [];

  for (const cell of top) {
    const towerH = elevRange * 0.06 * cell.p; // taller = higher risk
    bx.push(cell.x, cell.x, null);
    by.push(cell.y, cell.y, null);
    bz.push(cell.z, cell.z + towerH, null);
    colors.push(cell.p, cell.p, cell.p);
  }

  // Beacon top caps (sphere markers)
  const capX = top.map(c => c.x);
  const capY = top.map(c => c.y);
  const capZ = top.map(c => c.z + elevRange * 0.06 * c.p);
  const capP  = top.map(c => c.p);
  const capSz = top.map(c => 6 + c.p * 10);

  return [
    // Tower lines
    {
      type: 'scatter3d',
      mode: 'lines',
      name: '⚠️ Damage Hotspots',
      x: bx, y: by, z: bz,
      line: {
        width: 4,
        color: colors,
        colorscale: [[0,'#ff6600'],[0.5,'#ff1a1a'],[1,'#cc0000']],
        cmin: 0.6, cmax: 1.0,
      },
      hoverinfo: 'skip',
      showlegend: true,
    },
    // Beacon caps
    {
      type: 'scatter3d',
      mode: 'markers',
      name: '⚠️ Risk Beacons',
      x: capX, y: capY, z: capZ,
      marker: {
        size: capSz,
        color: capP,
        colorscale: [[0,'#ff9900'],[0.5,'#ff2200'],[1,'#990000']],
        cmin: 0.6, cmax: 1.0,
        opacity: 0.90,
        symbol: 'circle',
        line: { width: 1.5, color: '#ff0000' },
      },
      hovertemplate: 'High-risk zone<br>Risk: %{marker.color:.2f}<extra></extra>',
      showlegend: false,
    },
  ];
}

// ─────────────────────────────────────────────────────────────────────────────
// Rain particles: falling dots during active rainfall phase
// ─────────────────────────────────────────────────────────────────────────────
function buildRainParticles(surface3d, wave, frame) {
  if (!surface3d || wave < 0.18 || wave > 0.85) return null;
  const { x_km, y_km, elev_max } = surface3d;
  const xMin = x_km[0], xMax = x_km[x_km.length-1];
  const yMin = y_km[0], yMax = y_km[y_km.length-1];
  const elevRange = surface3d.elev_max - surface3d.elev_min;

  const count = 120;
  const rx = [], ry = [], rz = [];
  const seed = frame % 60;

  for (let i = 0; i < count; i++) {
    // Deterministic pseudo-random based on index + frame
    const t = (i * 0.618033988 + seed * 0.1) % 1;
    const s = (i * 0.381966011 + seed * 0.07) % 1;
    const fallFrac = ((i * 0.17 + frame * 0.03) % 1);
    rx.push(xMin + t * (xMax - xMin));
    ry.push(yMin + s * (yMax - yMin));
    rz.push(elev_max + elevRange * 0.4 * (1 - fallFrac));
  }

  return {
    type: 'scatter3d',
    mode: 'markers',
    name: '🌧️ Rainfall',
    x: rx, y: ry, z: rz,
    marker: {
      size: 1.8,
      color: `rgba(100,160,255,${0.4 + wave * 0.4})`,
      symbol: 'circle',
      opacity: 0.70,
    },
    hoverinfo: 'skip',
    showlegend: wave > 0.25,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Flow channel lines (scatter3d lines along ridge_points)
// ─────────────────────────────────────────────────────────────────────────────
function buildFlowChannels(surface3d, wave) {
  if (!surface3d || !surface3d.ridge_points || surface3d.ridge_points.length === 0) return null;
  const pts = surface3d.ridge_points;
  const elevRange = surface3d.elev_max - surface3d.elev_min;
  const opacity = 0.5 + wave * 0.4;

  return {
    type: 'scatter3d',
    mode: 'markers',
    name: '〰️ Flow Channels',
    x: pts.map(p => p[0]),
    y: pts.map(p => p[1]),
    z: pts.map(p => p[2] + elevRange * 0.012),
    marker: {
      size: 2.5,
      color: `rgba(0,180,120,${opacity})`,
      symbol: 'circle',
      opacity,
    },
    hovertemplate: 'Flow channel — %{z:.0f} m<extra></extra>',
    showlegend: true,
  };
}


// ═══════════════════════════════════════════════════════════════════════════
// MAIN COMPONENT
// ═══════════════════════════════════════════════════════════════════════════
export default function ThreeDValleySimulation({
  surface3d,
  regionName,
  stats,
  activeLayer,
  onChangeLayer,
  selectedCell,
  simpleView,
}) {
  // ── Playback ──
  const [rawProgress, setRawProgress] = useState(1.0);
  const [isPlaying,   setIsPlaying]   = useState(false);
  const [frame,       setFrame]       = useState(0);
  const animRef   = useRef(null);
  const lastTsRef = useRef(null);

  // ── Camera / view ──
  const [cameraPreset,  setCameraPreset]  = useState('city');
  const [cameraNonce,   setCameraNonce]   = useState(0);
  const [isAutoRotate,  setIsAutoRotate]  = useState(false);
  const rotAngleRef = useRef(0);
  const [zScale,        setZScale]        = useState(1.5);

  // ── Layer visibility ──
  const [showBuildings,  setShowBuildings]  = useState(true);
  const [showFlood,      setShowFlood]      = useState(true);
  const [showSlide,      setShowSlide]      = useState(true);
  const [showBeacons,    setShowBeacons]    = useState(true);
  const [showRain,       setShowRain]       = useState(true);
  const [showFlow,       setShowFlow]       = useState(false);
  const [showContours,   setShowContours]   = useState(false);

  // ── Overlay mode ──
  const [overlayMode, setOverlayMode] = useState('natural');

  const wave  = useMemo(() => easeInOut(Math.min(1, Math.max(0.01, rawProgress))), [rawProgress]);
  const phase = getPhase(wave);

  // ── RAF playback ──
  useEffect(() => {
    if (!isPlaying) {
      if (animRef.current) cancelAnimationFrame(animRef.current);
      lastTsRef.current = null;
      return;
    }
    function tick(ts) {
      if (!lastTsRef.current) lastTsRef.current = ts;
      const dt = (ts - lastTsRef.current) / 1000;
      lastTsRef.current = ts;
      setFrame(f => f + 1);
      setRawProgress(prev => {
        const next = prev + dt * 0.10;
        if (next >= 1.0) { setIsPlaying(false); return 1.0; }
        return next;
      });
      animRef.current = requestAnimationFrame(tick);
    }
    animRef.current = requestAnimationFrame(tick);
    return () => { if (animRef.current) cancelAnimationFrame(animRef.current); };
  }, [isPlaying]);

  // ── Auto-rotate (direct Plotly DOM relayout, zero re-renders) ──
  useEffect(() => {
    if (!isAutoRotate) return;
    let rafId;
    function rotateTick() {
      rotAngleRef.current = (rotAngleRef.current + 0.005) % (2 * Math.PI);
      const r = 2.0, a = rotAngleRef.current;
      const container = document.getElementById('dt-3d-plot');
      if (container?._fullLayout) {
        Plotly.relayout(container, { 'scene.camera.eye': { x: r*Math.cos(a), y: r*Math.sin(a), z: 0.80 } });
      }
      rafId = requestAnimationFrame(rotateTick);
    }
    rafId = requestAnimationFrame(rotateTick);
    return () => cancelAnimationFrame(rafId);
  }, [isAutoRotate]);

  // ── Build all traces ──
  const { traces, summary } = useMemo(() => {
    if (!surface3d?.elevation) return { traces: null, summary: null };

    const { size, x_km, y_km, elevation: elevMat } = surface3d;
    const elevRange = Math.max(100, surface3d.elev_max - surface3d.elev_min);
    const xSpan = x_km[x_km.length-1] - x_km[0];
    const ySpan = y_km[y_km.length-1] - y_km[0];

    // ── 1. Terrain surface color matrix ──────────────────────────────────
    // In 'natural' mode: use elevation-normalised value → satellite colorscale
    // In data modes: use the hazard field value
    const floodMat = surface3d.flood     || surface3d.probability;
    const landMat  = surface3d.landslide || surface3d.probability;
    const probMat  = surface3d.probability;

    const dataField =
      overlayMode === 'flood'       ? floodMat  :
      overlayMode === 'landslide'   ? landMat   :
      overlayMode === 'probability' ? probMat   :
      null; // null → natural elevation colour

    const surfaceColor = [];
    for (let r = 0; r < size; r++) {
      const row = [];
      for (let c = 0; c < size; c++) {
        const e = elevMat[r][c];
        if (e === null || e === undefined) { row.push(null); continue; }
        if (dataField) {
          const v = dataField[r][c];
          row.push(v !== null ? Math.min(1, (v||0) * wave) : null);
        } else {
          // natural: normalise elevation to [0,1]
          row.push((e - surface3d.elev_min) / Math.max(elevRange, 1));
        }
      }
      surfaceColor.push(row);
    }

    const meta = OVERLAY_META[overlayMode] || OVERLAY_META.natural;

    const built = [];

    // ── Terrain surface ───────────────────────────────────────────────────
    built.push({
      type: 'surface',
      name: '🏔 Terrain',
      x: x_km, y: y_km, z: elevMat,
      surfacecolor: surfaceColor,
      colorscale: meta.cs,
      cmin: 0, cmax: 1,
      showscale: overlayMode !== 'natural',
      colorbar: overlayMode !== 'natural' ? {
        title: { text: meta.label, font: { color: '#374151', size: 11 } },
        tickfont: { color: '#6b7280', size: 10 },
        thickness: 14, len: 0.65, x: 1.01,
      } : undefined,
      lighting: {
        ambient:  0.60,
        diffuse:  0.90,
        specular: 0.25,
        roughness:0.55,
        fresnel:  0.20,
      },
      lightposition: { x: 2000, y: -1500, z: 3500 },
      contours: showContours ? {
        z: {
          show: true,
          usecolormap: false,
          color: 'rgba(255,255,255,0.3)',
          width: 1,
          size: Math.round(elevRange / 8),
          project: { z: false },
        },
      } : {},
      connectgaps: true,
      hovertemplate:
        'East: %{x:.1f} km · North: %{y:.1f} km<br>Elevation: %{z:.0f} m<extra></extra>',
    });

    // ── Flood water surface ───────────────────────────────────────────────
    if (showFlood) {
      const fs = buildFloodSurface(surface3d, wave);
      if (fs) built.push(fs);
    }

    // ── Landslide patches ─────────────────────────────────────────────────
    if (showSlide) {
      const ls = buildLandslideSurface(surface3d, wave);
      if (ls) built.push(ls);
    }

    // ── City buildings ────────────────────────────────────────────────────
    if (showBuildings) {
      const city = buildCityMesh(surface3d, wave);
      if (city) built.push(city);
    }

    // ── Flow channels ─────────────────────────────────────────────────────
    if (showFlow) {
      const fc = buildFlowChannels(surface3d, wave);
      if (fc) built.push(fc);
    }

    // ── Damage hotspot beacons ────────────────────────────────────────────
    if (showBeacons) {
      const beacons = buildHotspotBeacons(surface3d, wave);
      if (beacons) beacons.forEach(b => built.push(b));
    }

    // ── Rain particles ────────────────────────────────────────────────────
    if (showRain) {
      const rain = buildRainParticles(surface3d, wave, frame);
      if (rain) built.push(rain);
    }

    // ── Selected-cell pin ─────────────────────────────────────────────────
    if (selectedCell && Number.isFinite(selectedCell.elev)) {
      const midX = x_km[Math.floor(size / 2)];
      const midY = y_km[Math.floor(size / 2)];
      built.push({
        type: 'scatter3d', mode: 'markers+text',
        name: `📍 Selected #${selectedCell.cell_id}`,
        x: [midX], y: [midY],
        z: [selectedCell.elev + elevRange * 0.12],
        text: [`#${selectedCell.cell_id}`],
        textposition: 'top center',
        textfont: { color: '#1e3a8a', size: 12, family: 'monospace' },
        marker: { size: 10, color: '#1d4ed8', symbol: 'diamond', opacity: 1 },
        showlegend: false,
      });
    }

    return {
      traces: built,
      summary: {
        xAspect: parseFloat((xSpan / Math.max(xSpan, ySpan, 0.1)).toFixed(3)),
        yAspect: parseFloat((ySpan / Math.max(xSpan, ySpan, 0.1)).toFixed(3)),
      },
    };
  }, [
    surface3d, overlayMode, wave, frame,
    showBuildings, showFlood, showSlide, showBeacons, showRain, showFlow, showContours,
    selectedCell,
  ]);

  const handleCameraPreset = useCallback((key) => {
    setCameraPreset(key);
    setCameraNonce(n => n + 1);
    setIsAutoRotate(false);
  }, []);

  // ── Loading state ──
  if (!surface3d || !traces) {
    return (
      <div style={{
        display: 'flex', flexDirection: 'column', alignItems: 'center',
        justifyContent: 'center', gap: 16, padding: 48,
        background: 'linear-gradient(180deg,#0d1b2a 0%,#1a3a1a 100%)',
        borderRadius: 12, minHeight: 400,
      }}>
        <Mountain size={48} style={{ color: '#4e8c2f', opacity: 0.7 }} />
        <div style={{ color: '#a0b8a0', fontSize: '1rem', fontWeight: 600 }}>
          Loading 3D Terrain…
        </div>
        <div style={{ color: '#607860', fontSize: '0.82rem' }}>
          Run a simulation first to generate the DEM surface
        </div>
      </div>
    );
  }

  const xAspect = summary?.xAspect ?? 1;
  const yAspect = summary?.yAspect ?? 1;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>

      {/* ═══ CONTROL PANEL ════════════════════════════════════════════════ */}
      <div style={{
        background: '#1a1f2e',
        borderRadius: 10,
        padding: '10px 14px',
        display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 14,
        border: '1px solid #2d3748',
      }}>

        {/* Playback */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <button
            onClick={() => {
              if (!isPlaying && rawProgress >= 0.99) setRawProgress(0.01);
              setIsPlaying(p => !p);
            }}
            style={btnStyle('#1565c0', '#1976d2')}
          >
            {isPlaying ? <Pause size={13}/> : <Play size={13}/>}
            {isPlaying ? 'Pause' : 'Play Storm'}
          </button>
          <button
            onClick={() => { setRawProgress(0.01); setIsPlaying(true); }}
            style={btnStyle('#374151', '#4b5563')}
          >
            <RotateCcw size={12}/> Restart
          </button>
          <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
            <input type="range" min="0.01" max="1" step="0.01" value={rawProgress}
              onChange={e => { setIsPlaying(false); setRawProgress(Number(e.target.value)); }}
              style={{ width: 110, accentColor: '#1976d2' }}
            />
            <span style={{ color: '#93c5fd', fontSize: '0.78rem', fontWeight: 700, minWidth: 36 }}>
              {Math.round(rawProgress * 100)}%
            </span>
          </div>
        </div>

        {/* Phase badge */}
        <div style={{
          display: 'flex', alignItems: 'center', gap: 6,
          background: phase.color + '33', border: `1px solid ${phase.color}66`,
          borderRadius: 20, padding: '4px 12px', fontSize: '0.78rem',
          color: '#f1f5f9', fontWeight: 600,
        }}>
          <span style={{ fontSize: '1rem' }}>{phase.icon}</span>
          {phase.label}
        </div>

        {/* Overlay mode */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          {Object.entries({ natural:'🌿 Natural', flood:'🌊 Flood', landslide:'🏔 Slide', probability:'⚠️ Risk' }).map(([id, lbl]) => (
            <button key={id}
              onClick={() => { setOverlayMode(id); if (id !== 'natural') onChangeLayer(id === 'probability' ? 'risk' : id); }}
              style={pillStyle(overlayMode === id)}
            >{lbl}</button>
          ))}
        </div>

        {/* Camera presets */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <Eye size={12} style={{ color: '#94a3b8' }} />
          {Object.entries({ city:'City', valley:'Valley', peak:'Peak', top:'Top', oblique:'Oblique' }).map(([k, lbl]) => (
            <button key={k}
              onClick={() => handleCameraPreset(k)}
              style={pillStyle(cameraPreset === k && !isAutoRotate, true)}
            >{lbl}</button>
          ))}
          <button onClick={() => setIsAutoRotate(v => !v)}
            style={pillStyle(isAutoRotate, true)}
          ><Wind size={11}/></button>
        </div>

        {/* Z scale */}
        <label style={{ display: 'flex', alignItems: 'center', gap: 5, color: '#94a3b8', fontSize: '0.76rem' }}>
          <Mountain size={12}/>
          <input type="range" min="0.5" max="3.5" step="0.1" value={zScale}
            onChange={e => setZScale(Number(e.target.value))}
            style={{ width: 60, accentColor: '#4e8c2f' }}
          />
          <span style={{ color: '#a3e635', fontWeight: 700 }}>{zScale.toFixed(1)}×</span>
        </label>
      </div>

      {/* ═══ LAYER TOGGLES ════════════════════════════════════════════════ */}
      <div style={{
        background: '#111827', borderRadius: 8, padding: '8px 14px',
        display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center',
        border: '1px solid #1f2937',
      }}>
        <span style={{ color: '#6b7280', fontSize: '0.74rem', fontWeight: 600, marginRight: 4 }}>
          <Layers size={12} style={{ verticalAlign: 'middle', marginRight: 3 }}/>LAYERS
        </span>
        {[
          { key:'buildings', icon:<Building2 size={12}/>,  label:'Buildings',  val:showBuildings,  set:setShowBuildings,  color:'#d8d0c8' },
          { key:'flood',     icon:<Droplets size={12}/>,   label:'Flood Water',val:showFlood,      set:setShowFlood,      color:'#3b82f6' },
          { key:'slide',     icon:<Mountain size={12}/>,   label:'Landslides', val:showSlide,      set:setShowSlide,      color:'#f97316' },
          { key:'beacons',   icon:<AlertTriangle size={12}/>,label:'Hotspots', val:showBeacons,    set:setShowBeacons,    color:'#ef4444' },
          { key:'rain',      icon:<CloudRain size={12}/>,  label:'Rain',       val:showRain,       set:setShowRain,       color:'#93c5fd' },
          { key:'flow',      icon:<Droplets size={12}/>,   label:'Channels',   val:showFlow,       set:setShowFlow,       color:'#34d399' },
          { key:'contours',  icon:null,                    label:'Contours',   val:showContours,   set:setShowContours,   color:'#ffffff' },
        ].map(({ key, icon, label, val, set, color }) => (
          <label key={key} style={{
            display: 'inline-flex', alignItems: 'center', gap: 5, cursor: 'pointer',
            color: val ? color : '#4b5563', fontSize: '0.76rem', fontWeight: 600,
            userSelect: 'none', transition: 'color 0.15s',
          }}>
            <input type="checkbox" checked={val} onChange={e => set(e.target.checked)}
              style={{ accentColor: color, width: 13, height: 13 }}
            />
            {icon}{label}
          </label>
        ))}
      </div>

      {/* ═══ PHASE STATUS BAR ═════════════════════════════════════════════ */}
      <div style={{
        background: `linear-gradient(90deg, ${phase.color}22, transparent)`,
        border: `1px solid ${phase.color}44`,
        borderRadius: 8, padding: '6px 14px',
        display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between',
        alignItems: 'center', gap: 8, fontSize: '0.78rem', color: '#cbd5e1',
      }}>
        <span>
          <strong style={{ color: '#f1f5f9' }}>{regionName}</strong>
          {' · '}Elev:{' '}
          <span style={{ color: '#a3e635', fontFamily: 'monospace' }}>
            {Math.round(surface3d.elev_min)}–{Math.round(surface3d.elev_max)} m
          </span>
          {' · '}{phase.icon} <strong>{phase.label}</strong>
          <span style={{ color: '#64748b', marginLeft: 6 }}>— {phase.desc}</span>
        </span>
        <span style={{ fontFamily: 'monospace', color: '#64748b', fontSize: '0.73rem' }}>
          {surface3d.size}×{surface3d.size} mesh · bilinear DEM
          {surface3d.ridge_points ? ` · ${surface3d.ridge_points.length} flow pts` : ''}
          {stats?.grid?.graphNodes ? ` · ${stats.grid.graphNodes.toLocaleString()} nodes` : ''}
        </span>
      </div>

      {/* ═══ 3D PLOT ══════════════════════════════════════════════════════ */}
      <div style={{
        borderRadius: 10, overflow: 'hidden',
        border: '1px solid #1f2937',
        boxShadow: '0 4px 32px rgba(0,0,0,0.5)',
      }}>
        <Plot
          divId="dt-3d-plot"
          data={traces}
          layout={{
            autosize: true,
            uirevision: `${regionName}-${cameraPreset}-${cameraNonce}`,
            paper_bgcolor: '#0d1520',
            plot_bgcolor:  '#0d1520',
            margin: { l: 0, r: 0, t: 0, b: 0 },
            showlegend: true,
            legend: {
              x: 0.01, y: 0.98,
              bgcolor: 'rgba(13,21,32,0.88)',
              bordercolor: '#1f2937',
              borderwidth: 1,
              font: { color: '#cbd5e1', size: 11 },
            },
            scene: {
              bgcolor: '#0d1520',
              xaxis: {
                title: { text: 'East (km)', font: { color: '#475569', size: 10 } },
                gridcolor: '#1e293b', color: '#475569',
                showbackground: true, backgroundcolor: '#0d1520',
                showspikes: false,
              },
              yaxis: {
                title: { text: 'North (km)', font: { color: '#475569', size: 10 } },
                gridcolor: '#1e293b', color: '#475569',
                showbackground: true, backgroundcolor: '#0d1520',
                showspikes: false,
              },
              zaxis: {
                title: { text: 'Elevation (m)', font: { color: '#475569', size: 10 } },
                gridcolor: '#1e293b', color: '#475569',
                showbackground: true, backgroundcolor: '#111827',
                showspikes: false,
              },
              aspectmode: 'manual',
              aspectratio: {
                x: xAspect * 1.5,
                y: yAspect * 1.4,
                z: 0.42 * zScale,
              },
              camera: {
                ...(CAMERAS[cameraPreset] || CAMERAS.city),
                projection: { type: 'perspective' },
              },
              dragmode: 'orbit',
            },
          }}
          useResizeHandler
          style={{ width: '100%', height: '620px' }}
          config={{
            displaylogo: false,
            responsive: true,
            modeBarButtonsToRemove: ['resetCameraLastSave3d'],
            toImageButtonOptions: {
              format: 'png',
              filename: `${regionName.toLowerCase().replace(/\s+/g,'_')}_digital_twin`,
              width: 1920, height: 1080,
            },
          }}
        />
      </div>

      {/* ═══ LEGEND STRIP ═════════════════════════════════════════════════ */}
      <div style={{
        background: '#111827', borderRadius: 8, padding: '8px 14px',
        display: 'flex', flexWrap: 'wrap', gap: 16, alignItems: 'center',
        fontSize: '0.74rem', color: '#6b7280', border: '1px solid #1f2937',
      }}>
        {[
          { swatch: 'linear-gradient(90deg,#1a3a1a,#4e8c2f,#9e7a44,#a09080)', label: 'Forest → Bare Rock' },
          { swatch: 'linear-gradient(90deg,rgba(30,100,220,0.2),rgba(10,40,170,0.9))',  label: 'Flood Water' },
          { swatch: 'linear-gradient(90deg,rgba(255,160,0,0.4),rgba(150,0,0,0.9))',     label: 'Landslide Zone' },
          { swatch: 'linear-gradient(90deg,#ff9900,#cc0000)',                           label: 'Risk Hotspot' },
        ].map(({ swatch, label }) => (
          <span key={label} style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
            <span style={{ width: 48, height: 9, background: swatch, borderRadius: 3, display: 'inline-block', border: '1px solid #374151' }} />
            {label}
          </span>
        ))}
        <span style={{ marginLeft: 'auto' }}>
          Overlay: <strong style={{ color: '#94a3b8' }}>{OVERLAY_META[overlayMode]?.label}</strong>
        </span>
      </div>
    </div>
  );
}

// ── Style helpers (keep inline, no extra CSS files needed) ──────────────────
function btnStyle(bg, hover) {
  return {
    display: 'inline-flex', alignItems: 'center', gap: 5,
    background: bg, color: '#f1f5f9', border: 'none',
    borderRadius: 7, padding: '6px 12px', fontSize: '0.78rem',
    fontWeight: 600, cursor: 'pointer',
    transition: 'background 0.15s',
  };
}
function pillStyle(active, small = false) {
  return {
    display: 'inline-flex', alignItems: 'center', gap: 4,
    background: active ? '#1e3a5f' : 'transparent',
    color: active ? '#93c5fd' : '#6b7280',
    border: `1px solid ${active ? '#3b82f6' : '#374151'}`,
    borderRadius: 6,
    padding: small ? '3px 8px' : '4px 11px',
    fontSize: small ? '0.72rem' : '0.76rem',
    fontWeight: 600, cursor: 'pointer',
    transition: 'all 0.15s',
  };
}
