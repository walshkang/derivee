import { useEffect, useState, useRef } from 'preact/hooks';
import { type Map as MapLibreMap, Popup, type MapMouseEvent, type MapGeoJSONFeature } from 'maplibre-gl';
import { getCityDirectory } from '../utils/opfs';
import { getTransitLayerDisplayState, type UIState } from '../utils/displayModel';
import type { StopItem } from '../types/routing';
import {
  TRANSIT_LINES_SOURCE_ID,
  TRANSIT_LINES_CASING_LAYER_ID,
  TRANSIT_LINES_LAYER_ID,
  TRANSIT_STATIONS_SOURCE_ID,
  TRANSIT_STATIONS_LAYER_ID,
  STREET_LEGS_SOURCE_ID,
  STREET_LEGS_DASHED_LAYER_ID,
  STREET_LEGS_SOLID_LAYER_ID,
  BIKE_DOCKS_SOURCE_ID,
  BIKE_DOCKS_LAYER_ID,
  buildStationGeoJSON,
  getTransitLinesCasingLayerConfig,
  getTransitLinesLayerConfig,
  getTransitStationsLayerConfig,
  getTransitBusStopsLayerConfig,
  getBikeDocksLayerConfig,
  TRANSIT_BUS_STOPS_LAYER_ID,
  escapeHtml,
  highlightRouteOnMap,
  clipRouteShapeToStops,
  updateStreetLegsOnMap,
  loadTransitLinesGeoJson,
} from '../utils/transitOverlays';
import type { TransitLegDisplay } from '../utils/itineraryDisplay';
import type { StreetLegSpec } from '../types/streetRouting';

export interface JourneyHighlightState {
  focusedRouteId: string;
  journeyRouteIds: string[];
  tappedLeg: TransitLegDisplay;
  stopsMap?: Map<number, StopItem>;
  routeColor?: string;
  casingColor?: string;
}

interface TransitOverlaysProps {
  map: MapLibreMap | null;
  slug?: string;
  isPackInstalled?: boolean;
  onSelectStation?: (station: { id: string; name: string }) => void;
  onPickMapPoint?: (point: { lat: number; lng: number }) => void;
  focusedRouteId?: string | null;
  journeyHighlight?: JourneyHighlightState | null;
  activeStreetLegs?: StreetLegSpec[];
}

export function TransitOverlays({
  map,
  slug = 'nyc',
  isPackInstalled,
  onSelectStation,
  onPickMapPoint,
  focusedRouteId = null,
  journeyHighlight = null,
  activeStreetLegs = [],
}: TransitOverlaysProps) {
  const [transitState, setTransitState] = useState<UIState>('ready');
  const [selectedStation, setSelectedStation] = useState<{ id: string; name: string } | null>(null);
  const popupRef = useRef<Popup | null>(null);
  const linesGeojsonRef = useRef<any>(null);
  const onSelectStationRef = useRef(onSelectStation);
  const preInstallMissingSlugsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    onSelectStationRef.current = onSelectStation;
  }, [onSelectStation]);

  useEffect(() => {
    if (!map) return;

    let isCancelled = false;
    const abortController = new AbortController();
    let clickHandler: ((e: MapMouseEvent & { features?: MapGeoJSONFeature[] }) => void) | null = null;
    let enterHandler: (() => void) | null = null;
    let leaveHandler: (() => void) | null = null;

    const loadOverlays = async () => {
      const packInstalled = Boolean(isPackInstalled);
      if (packInstalled) {
        setTransitState('loading');
      }
      try {
        const linesGeojson = await loadTransitLinesGeoJson(slug, {
          isPackInstalled: packInstalled,
          readOpfsText: async (citySlug, fileName) => {
            const dir = await getCityDirectory(citySlug);
            if (!dir) return null;
            try {
              const handle = await dir.getFileHandle(fileName);
              const file = await handle.getFile();
              return await file.text();
            } catch {
              return null;
            }
          },
          fetchPreInstallGeoJson: async (citySlug) => {
            if (preInstallMissingSlugsRef.current.has(citySlug)) return null;
            const res = await fetch(`/api/transit-lines?city=${encodeURIComponent(citySlug)}`, {
              signal: abortController.signal,
            });
            if (res.status === 404) {
              preInstallMissingSlugsRef.current.add(citySlug);
              return null;
            }
            if (!res.ok) return null;
            const ct = res.headers.get('content-type') || '';
            if (!ct.includes('json')) return null;
            return await res.json();
          },
        });

        if (isCancelled) return;
        if (!linesGeojson) {
          setTransitState('ready');
          return;
        }

        if (!packInstalled) {
          setTransitState('loading');
        }

        const stopsRes = await fetch('/data/stops.json', {
          signal: abortController.signal,
        });
        if (!stopsRes.ok) throw new Error(`HTTP ${stopsRes.status}`);
        const stopsData = (await stopsRes.json()) as StopItem[];

        if (isCancelled) return;
        linesGeojsonRef.current = linesGeojson;

        // 1. Ribbons source & layers (dual-layer: casing underneath, colored stroke on top)
        if (!map.getSource(TRANSIT_LINES_SOURCE_ID)) {
          map.addSource(TRANSIT_LINES_SOURCE_ID, {
            type: 'geojson',
            data: linesGeojson,
          });
        }
        if (!map.getLayer(TRANSIT_LINES_CASING_LAYER_ID)) {
          map.addLayer(getTransitLinesCasingLayerConfig());
        }
        if (!map.getLayer(TRANSIT_LINES_LAYER_ID)) {
          map.addLayer(getTransitLinesLayerConfig());
        }

        // 2. Station bullets source & layer (built from stops.json data)
        if (!map.getSource(TRANSIT_STATIONS_SOURCE_ID)) {
          const stationsGeojson = buildStationGeoJSON(stopsData);
          map.addSource(TRANSIT_STATIONS_SOURCE_ID, {
            type: 'geojson',
            data: stationsGeojson as unknown as GeoJSON.GeoJSON,
          });
          map.addLayer(getTransitStationsLayerConfig());
          // Bus stops: separate layer, only at street-level zoom
          if (!map.getLayer(TRANSIT_BUS_STOPS_LAYER_ID)) {
            map.addLayer(getTransitBusStopsLayerConfig());
          }
        }

        // 2b. Bike dock source & layer (from bikestations.json in OPFS, if present)
        if (!map.getSource(BIKE_DOCKS_SOURCE_ID)) {
          try {
            const root = await navigator.storage.getDirectory();
            const cityDir = await root.getDirectoryHandle('nyc', { create: false });
            const fileHandle = await cityDir.getFileHandle('bikestations.json');
            const file = await fileHandle.getFile();
            const text = await file.text();
            const data = JSON.parse(text);
            const stations = data.stations || [];
            const geojson = {
              type: 'FeatureCollection',
              features: stations.map((s: any) => ({
                type: 'Feature',
                geometry: { type: 'Point', coordinates: [s.lon, s.lat] },
                properties: {
                  id: s.station_id,
                  name: s.name,
                  capacity: s.capacity,
                },
              })),
            };
            map.addSource(BIKE_DOCKS_SOURCE_ID, {
              type: 'geojson',
              data: geojson as unknown as GeoJSON.GeoJSON,
            });
            if (!map.getLayer(BIKE_DOCKS_LAYER_ID)) {
              map.addLayer(getBikeDocksLayerConfig());
            }
          } catch {
            // bikestations.json not present (v5 pack) — skip silently
          }
        }

        // 3. Tappable stations: select on click & display popup
        clickHandler = (e: MapMouseEvent & { features?: MapGeoJSONFeature[] }) => {
          if (!e.features || e.features.length === 0) return;
          const feat = e.features[0];
          const props = feat.properties || {};
          const id = String(props.id ?? '');
          const name = String(props.name || 'Station');
          const geom = feat.geometry as GeoJSON.Point;
          const coords = geom.coordinates.slice() as [number, number];

          setSelectedStation({ id, name });
          if (onSelectStationRef.current) {
            onSelectStationRef.current({ id, name });
          }

          if (popupRef.current) {
            popupRef.current.remove();
          }

          const popup = new Popup({
            closeButton: true,
            closeOnClick: false,
            offset: 8,
            className: 'station-bullet-popup',
          })
            .setLngLat(coords)
            .setHTML(`<div class="station-bullet-popup-title">${escapeHtml(name)}</div>`)
            .addTo(map);

          popup.on('close', () => {
            popupRef.current = null;
            setSelectedStation(null);
          });

          popupRef.current = popup;
        };

        enterHandler = () => {
          map.getCanvas().style.cursor = 'pointer';
        };

        leaveHandler = () => {
          map.getCanvas().style.cursor = '';
        };

        if (clickHandler) {
          map.off('click', TRANSIT_STATIONS_LAYER_ID, clickHandler);
          map.off('click', TRANSIT_BUS_STOPS_LAYER_ID, clickHandler);
        }
        if (enterHandler) {
          map.off('mouseenter', TRANSIT_STATIONS_LAYER_ID, enterHandler);
          map.off('mouseenter', TRANSIT_BUS_STOPS_LAYER_ID, enterHandler);
        }
        if (leaveHandler) {
          map.off('mouseleave', TRANSIT_STATIONS_LAYER_ID, leaveHandler);
          map.off('mouseleave', TRANSIT_BUS_STOPS_LAYER_ID, leaveHandler);
        }

        map.on('click', TRANSIT_STATIONS_LAYER_ID, clickHandler);
        map.on('click', TRANSIT_BUS_STOPS_LAYER_ID, clickHandler);
        map.on('mouseenter', TRANSIT_STATIONS_LAYER_ID, enterHandler);
        map.on('mouseenter', TRANSIT_BUS_STOPS_LAYER_ID, enterHandler);
        map.on('mouseleave', TRANSIT_STATIONS_LAYER_ID, leaveHandler);
        map.on('mouseleave', TRANSIT_BUS_STOPS_LAYER_ID, leaveHandler);

        // Bike dock tap: show popup with name and capacity
        // (Live availability via /api/bikeshare/status comes in follow-up)
        const dockClickHandler = async (e: MapMouseEvent & { features?: MapGeoJSONFeature[] }) => {
          if (!e.features || e.features.length === 0) return;
          const feat = e.features[0];
          const props = feat.properties || {};
          const stationId = String(props.id || '');
          const name = String(props.name || 'Bike Dock');
          const geom = feat.geometry as GeoJSON.Point;
          const coords = geom.coordinates.slice() as [number, number];

          if (popupRef.current) {
            popupRef.current.remove();
          }

          // Show loading popup immediately
          const popup = new Popup({
            closeButton: true,
            closeOnClick: false,
            offset: 8,
            className: 'bike-dock-popup',
          })
            .setLngLat(coords)
            .setHTML(`<div><strong>🚲 ${escapeHtml(name)}</strong><br/><span>Loading availability…</span></div>`)
            .addTo(map);
          popupRef.current = popup;

          // Fetch live availability (worker endpoint, fallback to direct GBFS)
          try {
            let statusData = null;
            try {
              const res = await fetch('/api/bikeshare/status');
              if (res.ok) statusData = await res.json();
            } catch { /* worker not deployed yet */ }

            if (!statusData) {
              const res = await fetch('https://gbfs.lyft.com/gbfs/2.3/bkn/en/station_status.json');
              if (res.ok) statusData = await res.json();
            }

            if (statusData?.data?.stations) {
              const station = statusData.data.stations.find((s: any) => String(s.station_id) === stationId);
              if (station) {
                const bikes = station.num_bikes_available ?? 0;
                const docks = station.num_docks_available ?? 0;
                const renting = station.is_renting ? '' : ' (not renting)';
                popup.setHTML(
                  `<div><strong>🚲 ${escapeHtml(name)}</strong><br/>` +
                  `<span>${bikes} bikes · ${docks} docks${renting}</span></div>`
                );
                return;
              }
            }
            popup.setHTML(`<div><strong>🚲 ${escapeHtml(name)}</strong><br/><span>Availability unavailable</span></div>`);
          } catch {
            popup.setHTML(`<div><strong>🚲 ${escapeHtml(name)}</strong><br/><span>Availability unavailable</span></div>`);
          }
        };
        map.on('click', BIKE_DOCKS_LAYER_ID, dockClickHandler);

        setTransitState('ready');
      } catch (err) {
        if (!isCancelled && !abortController.signal.aborted) {
          setTransitState('error');
        }
      }
    };

    const handleStyleLoad = () => {
      if (!isCancelled) {
        loadOverlays();
      }
    };

    map.on('style.load', handleStyleLoad);
    loadOverlays();

    return () => {
      isCancelled = true;
      abortController.abort();
      map.off('style.load', handleStyleLoad);
      if (popupRef.current) {
        popupRef.current.remove();
        popupRef.current = null;
      }
      if (map.getStyle()) {
        if (clickHandler) map.off('click', TRANSIT_STATIONS_LAYER_ID, clickHandler);
        if (enterHandler) map.off('mouseenter', TRANSIT_STATIONS_LAYER_ID, enterHandler);
        if (leaveHandler) map.off('mouseleave', TRANSIT_STATIONS_LAYER_ID, leaveHandler);
        if (map.getLayer(STREET_LEGS_SOLID_LAYER_ID)) map.removeLayer(STREET_LEGS_SOLID_LAYER_ID);
        if (map.getLayer(STREET_LEGS_DASHED_LAYER_ID)) map.removeLayer(STREET_LEGS_DASHED_LAYER_ID);
        if (map.getSource(STREET_LEGS_SOURCE_ID)) map.removeSource(STREET_LEGS_SOURCE_ID);
        if (map.getLayer(BIKE_DOCKS_LAYER_ID)) map.removeLayer(BIKE_DOCKS_LAYER_ID);
        if (map.getSource(BIKE_DOCKS_SOURCE_ID)) map.removeSource(BIKE_DOCKS_SOURCE_ID);
        if (map.getLayer(TRANSIT_BUS_STOPS_LAYER_ID)) map.removeLayer(TRANSIT_BUS_STOPS_LAYER_ID);
        if (map.getLayer(TRANSIT_STATIONS_LAYER_ID)) map.removeLayer(TRANSIT_STATIONS_LAYER_ID);
        if (map.getLayer(TRANSIT_LINES_LAYER_ID)) map.removeLayer(TRANSIT_LINES_LAYER_ID);
        if (map.getLayer(TRANSIT_LINES_CASING_LAYER_ID)) map.removeLayer(TRANSIT_LINES_CASING_LAYER_ID);
        if (map.getSource(TRANSIT_STATIONS_SOURCE_ID)) map.removeSource(TRANSIT_STATIONS_SOURCE_ID);
        if (map.getSource(TRANSIT_LINES_SOURCE_ID)) map.removeSource(TRANSIT_LINES_SOURCE_ID);
      }
    };
  }, [map, slug, isPackInstalled]);

  useEffect(() => {
    if (!map || !onPickMapPoint) return;
    const handleMapClick = (e: MapMouseEvent) => {
      const features = map.getLayer(TRANSIT_STATIONS_LAYER_ID)
        ? map.queryRenderedFeatures(e.point, { layers: [TRANSIT_STATIONS_LAYER_ID] })
        : [];
      if (features.length > 0) return;
      onPickMapPoint({
        lat: Number(e.lngLat.lat.toFixed(6)),
        lng: Number(e.lngLat.lng.toFixed(6)),
      });
    };
    map.on('click', handleMapClick);
    return () => {
      map.off('click', handleMapClick);
    };
  }, [map, onPickMapPoint]);

  useEffect(() => {
    if (!map || transitState !== 'ready') return;
    updateStreetLegsOnMap(map, activeStreetLegs);
  }, [map, transitState, activeStreetLegs]);

  useEffect(() => {
    if (!map || transitState !== 'ready') return;

    if (journeyHighlight && journeyHighlight.focusedRouteId) {
      let clippedCoords: [number, number][] | null = null;
      const {
        tappedLeg,
        stopsMap,
        focusedRouteId,
        journeyRouteIds,
        routeColor,
        casingColor,
      } = journeyHighlight;

      if (
        linesGeojsonRef.current &&
        stopsMap &&
        tappedLeg.boardStopId &&
        tappedLeg.exitStopId
      ) {
        const board = stopsMap.get(tappedLeg.boardStopId);
        const alight = stopsMap.get(tappedLeg.exitStopId);
        if (board && alight) {
          clippedCoords = clipRouteShapeToStops(
            linesGeojsonRef.current,
            focusedRouteId,
            [board.lon, board.lat],
            [alight.lon, alight.lat]
          );
        }
      }

      highlightRouteOnMap(map, focusedRouteId, {
        journeyRouteIds,
        clippedCoordinates: clippedCoords,
        routeColor,
        casingColor,
      });
    } else {
      highlightRouteOnMap(map, focusedRouteId);
    }

    return () => {
      highlightRouteOnMap(map, null);
    };
  }, [map, transitState, focusedRouteId, journeyHighlight]);

  const display = getTransitLayerDisplayState(transitState);

  return (
    <>
      {(transitState === 'loading' || transitState === 'error') && (
        <div class="transit-state-overlay" aria-live="polite">
          <div class={`transit-state-badge badge-${display.badge}`}>
            <span class={`badge-dot badge-dot-${display.badge}`} />
            <span>{display.text}</span>
          </div>
        </div>
      )}
      {selectedStation && (
        <div class="transit-selected-station-overlay" aria-live="polite">
          <div class="transit-selected-station-chip">
            <span class="transit-selected-station-dot" />
            <span class="transit-selected-station-name">{selectedStation.name}</span>
            <button
              type="button"
              class="transit-selected-station-close"
              onClick={() => {
                if (popupRef.current) {
                  popupRef.current.remove();
                  popupRef.current = null;
                }
                setSelectedStation(null);
              }}
              aria-label="Clear selected station"
            >
              ×
            </button>
          </div>
        </div>
      )}
    </>
  );
}
