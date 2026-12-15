export const BASEMAPS = [
  {
    id: 'topo',
    name: 'Terrain Map',
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}',
    attribution: '&copy; Esri World Topographic Map',
  },
  {
    id: 'osm',
    name: 'Street Map',
    url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    attribution: '&copy; OpenStreetMap contributors',
  },
  {
    id: 'satellite',
    name: 'Satellite',
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    attribution: '&copy; Esri World Imagery',
  },
];

export function getHazardColor(val, layerId) {
  if (layerId === 'diff_extreme') {
    const t = Math.max(0, Math.min(1, (val ?? 0) / 0.6));
    if (t < 0.25) return '#cbd5e1';
    if (t < 0.5) return '#438bb8';
    if (t < 0.75) return '#ea580c';
    return '#dc2626';
  }

  const v = Math.max(0, Math.min(1, Number(val) || 0));
  if (layerId === 'flood') {
    if (v < 0.20) return '#dbeafe';
    if (v < 0.45) return '#60a5fa';
    if (v < 0.70) return '#2563eb';
    return '#1e3a8a';
  }
  if (layerId === 'landslide') {
    if (v < 0.20) return '#fef3c7';
    if (v < 0.45) return '#f59e0b';
    if (v < 0.70) return '#ea580c';
    return '#9a3412';
  }
  if (v < 0.25) return '#22c55e';
  if (v < 0.50) return '#eab308';
  if (v < 0.75) return '#f97316';
  return '#dc2626';
}
