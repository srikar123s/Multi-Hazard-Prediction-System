import { useEffect, useRef } from 'react';
import L from 'leaflet';
import { ScaleControl, useMap } from 'react-leaflet';
import { getHazardColor } from './mapUtils';

export function MapController({ regionObj, resetToken }) {
  const map = useMap();
  const regionId = regionObj?.id;
  const center = regionObj?.center;
  const zoom = regionObj?.zoom;

  useEffect(() => {
    const container = map.getContainer();
    const ro = new ResizeObserver(() => {
      map.invalidateSize({ animate: false });
    });
    ro.observe(container);
    return () => ro.disconnect();
  }, [map]);

  useEffect(() => {
    if (center && zoom) {
      map.invalidateSize({ animate: false });
      map.setView(center, zoom, { animate: false });
      const t = setTimeout(() => {
        map.invalidateSize({ animate: false });
        map.setView(center, zoom, { animate: false });
      }, 150);
      return () => clearTimeout(t);
    }
    return undefined;
  }, [regionId, resetToken, center, zoom, map]);

  return <ScaleControl position="bottomright" imperial={false} />;
}

export function HazardGeoJsonLayer({
  data,
  activeLayer,
  showAdaptiveMesh,
  onSelectCell,
  regionKey,
  onlyCoarse = false,
}) {
  const map = useMap();
  const layerRef = useRef(null);
  const canvasRef = useRef(null);

  useEffect(() => {
    if (!canvasRef.current) {
      canvasRef.current = L.canvas({ padding: 0.5 });
    }

    if (layerRef.current) {
      map.removeLayer(layerRef.current);
      layerRef.current = null;
    }

    if (!data?.features?.length) return;

    const featuresList = onlyCoarse
      ? data.features.filter((f) => (f.properties?.level ?? 0) === 0)
      : [...data.features].sort(
          (a, b) => (a.properties?.level ?? 0) - (b.properties?.level ?? 0)
        );

    const geoLayer = L.geoJSON(
      { type: 'FeatureCollection', features: featuresList },
      {
        renderer: canvasRef.current,
        style: (feature) => {
          const props = feature.properties || {};
          const val = props[activeLayer] ?? props.probability ?? 0;
          const level = props.level ?? 0;
          const isRefined = showAdaptiveMesh && level > 0;
          return {
            fillColor: getHazardColor(val, activeLayer),
            fillOpacity: 0.56 + Math.min(0.28, (val || 0) * 0.28),
            color: isRefined
              ? level >= 2
                ? '#23332f'
                : '#244e55'
              : 'rgba(35, 51, 47, 0.16)',
            weight: isRefined ? (level >= 2 ? 1.25 : 0.85) : 0.35,
          };
        },
        onEachFeature: (feature, layer) => {
          layer.on('click', () => {
            if (onSelectCell) onSelectCell(feature.properties);
          });
        },
      }
    );

    geoLayer.addTo(map);
    layerRef.current = geoLayer;
    map.invalidateSize({ animate: false });

    return () => {
      if (layerRef.current) {
        map.removeLayer(layerRef.current);
        layerRef.current = null;
      }
    };
  }, [map, data, activeLayer, showAdaptiveMesh, onSelectCell, regionKey, onlyCoarse]);

  return null;
}

export function FlowCorridorsLayer({ corridors, selectedCell, neighbors }) {
  const map = useMap();
  const groupRef = useRef(null);

  useEffect(() => {
    if (groupRef.current) {
      map.removeLayer(groupRef.current);
      groupRef.current = null;
    }

    const group = L.layerGroup();

    if (corridors?.length) {
      corridors.forEach((edge) => {
        L.polyline(
          [
            [edge.lat1, edge.lon1],
            [edge.lat2, edge.lon2],
          ],
          {
            color: '#244e55',
            weight: 2,
            opacity: 0.65,
            interactive: false,
          }
        ).addTo(group);

        L.circleMarker([edge.lat2, edge.lon2], {
          radius: 2.5,
          color: '#438bb8',
          fillColor: '#438bb8',
          fillOpacity: 0.9,
          weight: 1,
          interactive: false,
        }).addTo(group);
      });
    }

    if (selectedCell && neighbors?.node) {
      const c = neighbors.node;
      neighbors.upstream?.forEach((u) => {
        L.polyline(
          [
            [u.lat, u.lon],
            [c.lat, c.lon],
          ],
          { color: '#16a34a', weight: 3, opacity: 0.9, interactive: false }
        ).addTo(group);
      });
      neighbors.downstream?.forEach((d) => {
        L.polyline(
          [
            [c.lat, c.lon],
            [d.lat, d.lon],
          ],
          { color: '#dc2626', weight: 3, opacity: 0.95, dashArray: '5,4', interactive: false }
        ).addTo(group);
      });
    }

    group.addTo(map);
    groupRef.current = group;

    return () => {
      if (groupRef.current) {
        map.removeLayer(groupRef.current);
        groupRef.current = null;
      }
    };
  }, [map, corridors, selectedCell, neighbors]);

  return null;
}
