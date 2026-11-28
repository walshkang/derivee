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
  buildStationGeoJSON,
  getTransitLinesCasingLayerConfig,
  getTransitLinesLayerConfig,
  getTransitStationsLayerConfig,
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
  onSelectStation?: (station: { id: number; name: string }) => void;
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
  const [selectedStation, setSelectedStation] = useState<{ id: number; name: string } | null>(null);
  const popupRef = useRef<Popup | null>(null);
  const linesGeojsonRef = useRef<any>(null);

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
            const res = await fetch(`/api/transit-lines?city=${encodeURIComponent(citySlug)}`, {
              signal: abortController.signal,
            });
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
        }

        // 3. Tappable stations: select on click & display popup
        clickHandler = (e: MapMouseEvent & { features?: MapGeoJSONFeature[] }) => {
          if (!e.features || e.features.length === 0) return;
          const feat = e.features[0];
          const props = feat.properties || {};
          const id = Number(props.id);
          const name = String(props.name || 'Station');
          const geom = feat.geometry as GeoJSON.Point;
          const coords = geom.coordinates.slice() as [number, number];

          setSelectedStation({ id, name });
          if (onSelectStation) {
            onSelectStation({ id, name });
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

        if (clickHandler) map.off('click', TRANSIT_STATIONS_LAYER_ID, clickHandler);
        if (enterHandler) map.off('mouseenter', TRANSIT_STATIONS_LAYER_ID, enterHandler);
        if (leaveHandler) map.off('mouseleave', TRANSIT_STATIONS_LAYER_ID, leaveHandler);

        map.on('click', TRANSIT_STATIONS_LAYER_ID, clickHandler);
        map.on('mouseenter', TRANSIT_STATIONS_LAYER_ID, enterHandler);
        map.on('mouseleave', TRANSIT_STATIONS_LAYER_ID, leaveHandler);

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
        if (map.getLayer(TRANSIT_STATIONS_LAYER_ID)) map.removeLayer(TRANSIT_STATIONS_LAYER_ID);
        if (map.getLayer(TRANSIT_LINES_LAYER_ID)) map.removeLayer(TRANSIT_LINES_LAYER_ID);
        if (map.getLayer(TRANSIT_LINES_CASING_LAYER_ID)) map.removeLayer(TRANSIT_LINES_CASING_LAYER_ID);
        if (map.getSource(TRANSIT_STATIONS_SOURCE_ID)) map.removeSource(TRANSIT_STATIONS_SOURCE_ID);
        if (map.getSource(TRANSIT_LINES_SOURCE_ID)) map.removeSource(TRANSIT_LINES_SOURCE_ID);
      }
    };
  }, [map, slug, isPackInstalled, onSelectStation]);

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
