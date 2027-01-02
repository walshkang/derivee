import { useState, useEffect, useMemo, useRef } from 'preact/hooks';
import type {
  StopItem,
  RouteItem,
  RoutingSegment,
  RoutingWorkerIncomingMessage,
  RoutingWorkerOutgoingMessage,
  RoutingProfile,
  RoutePatternEntry,
} from '../types/routing';
import {
  RouteComparisonView
} from './RouteComparisonView';
import {
  buildRankedItineraries,
  createRankedItinerary,
  computeDepartureSeconds,
  executeDualProfileRouting,
} from '../utils/routeComparison';
import {
  collectActiveStreetLegs,
  planMultimodalRoutes,
} from '../utils/multimodalRouting';
import {
  fetchDeltaReliability,
  fetchLiveCitiBike,
  fetchLiveMtaOutages,
  searchOnlinePlaces,
} from '../api/client';
import {
  ROUTING_FLAG_ALLOW_BUS,
  ROUTING_FLAG_NONE,
  ROUTING_FLAG_WHEELCHAIR_ACCESSIBLE,
} from '../types/routing';
import { useRouteHydration } from '../hooks/useRouteHydration';
import type {
  BikeDock,
  DeltaReliabilitySummary,
  EquipmentOutage,
  LegBoardingCoach,
  MultimodalItinerary,
  PlaceGeocodeItem,
  RouteEndpoint,
  StreetLegSpec,
} from '../types/streetRouting';
import { RoutingQueryWatchdog } from '../utils/tabSuspension';
import { createRoutesMap } from '../utils/routeBadge';
import { CityPicker } from './CityPicker';
import type { CityPickerState } from '../types/cityPicker';
import { reduceCityPickerState, fetchCitiesManifest } from '../utils/cityPicker';
import type { WorkerToMainMessage } from '../types/pack';
import { LegDetailView } from './LegDetailView';
import { LiveGoView } from './LiveGoView';
import type { TransitLegDisplay } from '../utils/itineraryDisplay';
import type { JourneyHighlightState } from './TransitOverlays';
import {
  endpointToFavorite,
  favoriteToEndpoint,
  isFavoriteEndpoint,
  resolveFavoriteStop,
  type SavedFavorite,
} from '../utils/favorites';
import { buildStopIdentityIndex } from '../utils/stopIdentity';

export interface PickedMapPoint {
  target: 'origin' | 'dest';
  lat: number;
  lng: number;
  nonce: number;
}

interface TripPlannerProps {
  isInstalled: boolean;
  isOnline?: boolean;
  favorites?: SavedFavorite[];
  onToggleFavorite?: (item: SavedFavorite) => void;
  onStopsLoaded?: (stopsMap: Map<number, StopItem>) => void;
  requestedStationDestination?: { id: string; name: string; ts: number } | null;
  onInspectStation?: (station: { id: string; name: string }) => void;
  onRoutesFound?: () => void;
  onFocusedRouteIdChange?: (routeId: string | null) => void;
  onSelectLeg?: (
    leg: TransitLegDisplay | null,
    highlight?: JourneyHighlightState | null
  ) => void;
  onStreetLegsChange?: (legs: StreetLegSpec[]) => void;
  pinPickTarget?: 'origin' | 'dest' | null;
  onRequestMapPick?: (target: 'origin' | 'dest' | null) => void;
  pickedMapPoint?: PickedMapPoint | null;
}

export function TripPlanner({
  isInstalled,
  isOnline = true,
  favorites = [],
  onToggleFavorite,
  onStopsLoaded,
  requestedStationDestination = null,
  onInspectStation,
  onRoutesFound,
  onFocusedRouteIdChange,
  onSelectLeg,
  onStreetLegsChange,
  pinPickTarget = null,
  onRequestMapPick,
  pickedMapPoint = null,
}: TripPlannerProps) {
  // Worker & Engine state
  const [worker, setWorker] = useState<Worker | null>(null);
  const [engineStatus, setEngineStatus] = useState<'warming_up' | 'ready' | 'error'>('warming_up');
  const [loadTimeMs, setLoadTimeMs] = useState<number | null>(null);
  const [engineError, setEngineError] = useState<string | null>(null);
  const [patterns, setPatterns] = useState<RoutePatternEntry[] | null>(null);

  // Stop data from stops.json
  const [stops, setStops] = useState<StopItem[]>([]);
  const [stopsMap, setStopsMap] = useState<Map<number, StopItem>>(new Map());
  const [usingPackStops, setUsingPackStops] = useState<boolean>(false);
  // GTFS ID -> timetable index mapping (engine uses sorted GTFS ID order)
  const [stopIndexMap, setStopIndexMap] = useState<Map<string, number>>(new Map());

  // Helper: get timetable index for a stop (engine expects sorted GTFS ID order)
  const getTimetableIndex = (stop: StopItem): number => {
    if (!usingPackStops && stop.gtfs_id) {
      const idx = stopIndexMap.get(stop.gtfs_id);
      if (idx !== undefined) return idx;
    }
    return stop.id;
  };

  // Stop lookup keyed by engine timetable index for segment rendering & coaching
  const engineStopsMap = useMemo(() => {
    if (usingPackStops || stopIndexMap.size === 0) {
      return stopsMap;
    }
    const mapped = new Map<number, StopItem>(stopsMap);
    for (const s of stops) {
      if (s.gtfs_id) {
        const idx = stopIndexMap.get(s.gtfs_id);
        if (idx !== undefined) {
          mapped.set(idx, s);
        }
      }
    }
    return mapped;
  }, [stops, stopsMap, stopIndexMap, usingPackStops]);

  const stopIdentityIndex = useMemo(
    () => buildStopIdentityIndex(stopsMap),
    [stopsMap]
  );

  useEffect(() => {
    if (stopsMap.size > 0) {
      onStopsLoaded?.(stopsMap);
    }
  }, [stopsMap]);

  // Route metadata from routes.json
  const [routesMap, setRoutesMap] = useState<Map<string, RouteItem>>(new Map());

  // Search input state
  const [originInput, setOriginInput] = useState<string>('');
  const [destInput, setDestInput] = useState<string>('');
  const [selectedOrigin, setSelectedOrigin] = useState<StopItem | null>(null);
  const [selectedDest, setSelectedDest] = useState<StopItem | null>(null);
  const [originEndpoint, setOriginEndpoint] = useState<RouteEndpoint | null>(null);
  const [destEndpoint, setDestEndpoint] = useState<RouteEndpoint | null>(null);
  const [geoStatusMessage, setGeoStatusMessage] = useState<string | null>(null);
  const [showOriginDropdown, setShowOriginDropdown] = useState<boolean>(false);
  const [showDestDropdown, setShowDestDropdown] = useState<boolean>(false);
  const [includeBike, setIncludeBike] = useState<boolean>(true);
  const [includeBus, setIncludeBus] = useState<boolean>(false); // 1C: bus toggle (default OFF)
  const [departureTime, setDepartureTime] = useState<string>(() => {
    const d = new Date();
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  });
  const [departureMode, setDepartureMode] = useState<'now' | 'depart_at'>('now');

  // Screen 4B Dual-Profile Routing State
  const [isRouting, setIsRouting] = useState<boolean>(false);
  const [fastestSegments, setFastestSegments] = useState<RoutingSegment[] | null>(null);
  const [fewestTransfersSegments, setFewestTransfersSegments] = useState<RoutingSegment[] | null>(null);
  const [lessWalkingSegments, setLessWalkingSegments] = useState<RoutingSegment[] | null>(null);
  const [multimodalItineraries, setMultimodalItineraries] = useState<MultimodalItinerary[]>([]);
  const [selectedItineraryId, setSelectedItineraryId] = useState<string | null>(null);
  const [activeProfile, setActiveProfile] = useState<RoutingProfile>('fastest');
  const [hasQueried, setHasQueried] = useState<boolean>(false);
  const [routeError, setRouteError] = useState<string | null>(null);
  const [selectedLeg, setSelectedLeg] = useState<TransitLegDisplay | null>(null);
  const [selectedLegCoach, setSelectedLegCoach] = useState<LegBoardingCoach | null>(null);
  const [selectedStreetLeg, setSelectedStreetLeg] = useState<StreetLegSpec | null>(null);
  const [bikeDocks, setBikeDocks] = useState<BikeDock[]>([]);
  const [outages, setOutages] = useState<EquipmentOutage[]>([]);
  const [avoidStairs, setAvoidStairs] = useState<boolean>(false);
  const [originGeoSuggestions, setOriginGeoSuggestions] = useState<PlaceGeocodeItem[]>([]);
  const [destGeoSuggestions, setDestGeoSuggestions] = useState<PlaceGeocodeItem[]>([]);
  const [reliabilitySummary, setReliabilitySummary] = useState<DeltaReliabilitySummary | null>(null);
  const [activeGoItinerary, setActiveGoItinerary] = useState<MultimodalItinerary | null>(null);


  const originContainerRef = useRef<HTMLDivElement | null>(null);
  const destContainerRef = useRef<HTMLDivElement | null>(null);
  const routingWatchdogRef = useRef<RoutingQueryWatchdog | null>(null);
  const isRoutingRef = useRef<boolean>(false);
  const pendingRouteRef = useRef<{ mode: 'now' | 'depart_at'; time: string } | null>(null);

  // 1. Fetch stops.json and routes.json offline
  useEffect(() => {
    let isMounted = true;
    fetch('/data/stops.json')
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
      })
      .then((data: StopItem[]) => {
        if (!isMounted) return;
        setStops(data);
        const map = new Map<number, StopItem>();
        for (const item of data) {
          map.set(item.id, item);
        }
        setStopsMap(map);
      })
      .catch((err) => {
        // eslint-disable-next-line no-console
        console.error('[TripPlanner] Failed to load stops.json:', err);
      });

    // Load stop_index.json (GTFS ID -> timetable index)
    fetch('/data/stop_index.json')
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
      })
      .then((data: Record<string, number>) => {
        if (!isMounted) return;
        setStopIndexMap(new Map(Object.entries(data)));
      })
      .catch((err) => {
        // eslint-disable-next-line no-console
        console.error('[TripPlanner] Failed to load stop_index.json:', err);
      });

    fetch('/data/routes.json')
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
      })
      .then((data: Record<string, RouteItem>) => {
        if (!isMounted) return;
        setRoutesMap(createRoutesMap(data));
      })
      .catch((err) => {
        // eslint-disable-next-line no-console
        console.error('[TripPlanner] Failed to load routes.json:', err);
      });

    return () => {
      isMounted = false;
    };
  }, []);

  // City Picker State (Wave M5c)
  const [cityPickerState, setCityPickerState] = useState<CityPickerState>({
    status: 'loading',
    activeCitySlug: 'nyc',
    cities: [],
    errorMessage: null,
    switchProgress: null,
  });

  const routingWorkerRef = useRef<Worker | null>(null);
  const installerWorkerRef = useRef<Worker | null>(null);

  const startRoutingWorker = (slug: string) => {
    if (routingWorkerRef.current) {
      routingWorkerRef.current.terminate();
      routingWorkerRef.current = null;
    }

    setEngineStatus('warming_up');
    setEngineError(null);

    const routingWorker = new Worker(
      new URL('../workers/routing.worker.ts', import.meta.url)
    );
    routingWorkerRef.current = routingWorker;

    routingWorker.onmessage = (event: MessageEvent<RoutingWorkerOutgoingMessage>) => {
      const data = event.data;
      if (data.type === 'READY') {
        setEngineStatus('ready');
        setLoadTimeMs(data.loadTimeMs);
        setPatterns(data.patterns ?? null);
        if (data.packStops && data.packStops.length > 0) {
          setUsingPackStops(true);
          setStops(data.packStops);
          const nextMap = new Map<number, StopItem>();
          for (const st of data.packStops) nextMap.set(st.id, st);
          setStopsMap(nextMap);
        }
        if (data.packRoutes) {
          setRoutesMap(createRoutesMap(data.packRoutes));
        }
      } else if (data.type === 'ERROR' && data.queryId === undefined) {
        routingWatchdogRef.current?.stop();
        routingWatchdogRef.current = null;
        setEngineStatus('error');
        setEngineError(data.message);
        setIsRouting(false);
      }
    };

    routingWorker.onerror = (err) => {
      routingWatchdogRef.current?.stop();
      routingWatchdogRef.current = null;
      // eslint-disable-next-line no-console
      console.error('[TripPlanner] Worker thread error:', err);
      setEngineStatus('error');
      setEngineError(err.message || 'Routing worker error');
      setIsRouting(false);
    };

    const initMsg: RoutingWorkerIncomingMessage = { type: 'INIT', city: slug };
    routingWorker.postMessage(initMsg);
    setWorker(routingWorker);
  };

  const loadCities = async () => {
    setCityPickerState((prev) => reduceCityPickerState(prev, { type: 'FETCH_START' }));
    try {
      const cities = await fetchCitiesManifest('/api/cities');
      setCityPickerState((prev) =>
        reduceCityPickerState(prev, { type: 'FETCH_SUCCESS', cities })
      );
    } catch (err: any) {
      setCityPickerState((prev) =>
        reduceCityPickerState(prev, {
          type: 'FETCH_ERROR',
          error: err?.message || 'Failed to load cities',
        })
      );
    }
  };

  // 2. Fetch cities manifest on mount
  useEffect(() => {
    loadCities();
  }, []);

  // 2.5 Fetch live Citi Bike inventory + hourly empirical reliability summary on mount/city change
  useEffect(() => {
    const controller = new AbortController();
    void fetchLiveCitiBike(controller.signal).then((feed) => {
      if (feed && Array.isArray(feed.docks)) {
        setBikeDocks(feed.docks);
      }
    });
    void fetchLiveMtaOutages(controller.signal).then((feed) => {
      if (feed && Array.isArray(feed.outages)) {
        setOutages(feed.outages);
      }
    });
    void fetchDeltaReliability(cityPickerState.activeCitySlug, controller.signal).then(
      (delta) => {
        if (delta) setReliabilitySummary(delta);
      }
    );
    return () => controller.abort();
  }, [cityPickerState.activeCitySlug]);

  // 2.6 Debounced bounded NYC address/place geocode lookup for Origin & Destination
  useEffect(() => {
    const trimmed = originInput.trim();
    if (
      !showOriginDropdown ||
      trimmed.length < 3 ||
      (selectedOrigin && trimmed === selectedOrigin.name) ||
      (originEndpoint && trimmed === originEndpoint.label)
    ) {
      setOriginGeoSuggestions([]);
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      const res = await searchOnlinePlaces(trimmed, controller.signal);
      if (!controller.signal.aborted) {
        setOriginGeoSuggestions(res);
      }
    }, 260);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [originInput, showOriginDropdown, selectedOrigin, originEndpoint]);

  useEffect(() => {
    const trimmed = destInput.trim();
    if (
      !showDestDropdown ||
      trimmed.length < 3 ||
      (selectedDest && trimmed === selectedDest.name) ||
      (destEndpoint && trimmed === destEndpoint.label)
    ) {
      setDestGeoSuggestions([]);
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      const res = await searchOnlinePlaces(trimmed, controller.signal);
      if (!controller.signal.aborted) {
        setDestGeoSuggestions(res);
      }
    }, 260);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [destInput, showDestDropdown, selectedDest, destEndpoint]);

  // 3. Manage Routing Worker lifecycle (lazy on installed, terminate on unmount)
  useEffect(() => {
    if (!isInstalled) return;

    startRoutingWorker(cityPickerState.activeCitySlug);

    return () => {
      if (routingWorkerRef.current) {
        routingWorkerRef.current.terminate();
        routingWorkerRef.current = null;
      }
      if (installerWorkerRef.current) {
        installerWorkerRef.current.terminate();
        installerWorkerRef.current = null;
      }
      setWorker(null);
      setEngineStatus('warming_up');
      if (routingWatchdogRef.current) {
        routingWatchdogRef.current.stop();
        routingWatchdogRef.current = null;
      }
    };
  }, [isInstalled]);

  // 4. Handle city switch flow (clear engine, install pack, re-hydrate)
  const handleSelectCity = (targetSlug: string) => {
    if (targetSlug === cityPickerState.activeCitySlug || cityPickerState.status === 'switching') {
      return;
    }

    const targetCity = cityPickerState.cities.find((c) => c.slug === targetSlug);
    const targetName = targetCity?.name || targetSlug.toUpperCase();

    setCityPickerState((prev) =>
      reduceCityPickerState(prev, { type: 'START_SWITCH', targetSlug, targetName })
    );

    // Clear current WASM engine instance and reset query state
    if (routingWorkerRef.current) {
      routingWorkerRef.current.terminate();
      routingWorkerRef.current = null;
      setWorker(null);
    }
    setEngineStatus('warming_up');
    setUsingPackStops(false);
    resetRoutes();
    setSelectedOrigin(null);
    setSelectedDest(null);
    setOriginEndpoint(null);
    setDestEndpoint(null);
    setOriginInput('');
    setDestInput('');

    // Spawn pack-installer worker
    if (installerWorkerRef.current) {
      installerWorkerRef.current.terminate();
      installerWorkerRef.current = null;
    }

    const installer = new Worker(
      new URL('../workers/pack-installer.worker.ts', import.meta.url),
      { type: 'module' }
    );
    installerWorkerRef.current = installer;

    installer.onmessage = (event: MessageEvent<WorkerToMainMessage>) => {
      const data = event.data;
      if (data.type === 'PROGRESS') {
        setCityPickerState((prev) =>
          reduceCityPickerState(prev, {
            type: 'SWITCH_PROGRESS',
            stage: data.stage,
            percent: data.percent,
            message: data.message,
          })
        );
      } else if (data.type === 'SUCCESS') {
        installer.terminate();
        installerWorkerRef.current = null;
        setCityPickerState((prev) =>
          reduceCityPickerState(prev, {
            type: 'SWITCH_SUCCESS',
            newActiveSlug: targetSlug,
          })
        );
        // Re-hydrate WASM engine with new city slug
        startRoutingWorker(targetSlug);
      } else if (data.type === 'ERROR') {
        installer.terminate();
        installerWorkerRef.current = null;
        setCityPickerState((prev) =>
          reduceCityPickerState(prev, {
            type: 'SWITCH_ERROR',
            error: data.message,
          })
        );
        setEngineStatus('error');
        setEngineError(data.message);
      }
    };

    installer.onerror = (err) => {
      installer.terminate();
      installerWorkerRef.current = null;
      setCityPickerState((prev) =>
        reduceCityPickerState(prev, {
          type: 'SWITCH_ERROR',
          error: err.message || 'Installer error',
        })
      );
      setEngineStatus('error');
      setEngineError(err.message || 'Pack installer error');
    };

    installer.postMessage({
      type: 'START_INSTALL',
      slug: targetSlug,
      packUrl: targetSlug === 'nyc' ? '/api/pack?v=8' : `/api/pack?city=${encodeURIComponent(targetSlug)}`,
    });
  };

  // Click outside listener for autocomplete dropdowns
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (
        originContainerRef.current &&
        !originContainerRef.current.contains(e.target as Node)
      ) {
        setShowOriginDropdown(false);
      }
      if (
        destContainerRef.current &&
        !destContainerRef.current.contains(e.target as Node)
      ) {
        setShowDestDropdown(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, []);

  // Filter autocomplete suggestions (deduped by stop name)
  // Apple Maps pattern: subway/rail stations rank above bus stops; bus results capped
  const rankSuggestions = (query: string): StopItem[] => {
    const q = query.trim().toLowerCase();
    const stations: StopItem[] = [];
    const busStops: StopItem[] = [];
    const seen = new Set<string>();
    for (const s of stops) {
      if (!s.name.toLowerCase().includes(q)) continue;
      if (seen.has(s.name)) continue;
      seen.add(s.name);
      if (s.t === 'b') {
        if (busStops.length < 3) busStops.push(s);
      } else {
        if (stations.length < 8) stations.push(s);
      }
      if (stations.length >= 8 && busStops.length >= 3) break;
    }
    return [...stations, ...busStops].slice(0, 8);
  };

  const originSuggestions = useMemo(() => {
    if (
      !originInput ||
      originInput.trim().length < 2 ||
      (selectedOrigin && originInput === selectedOrigin.name)
    ) {
      return [];
    }
    return rankSuggestions(originInput);
  }, [originInput, stops, selectedOrigin]);

  const destSuggestions = useMemo(() => {
    if (
      !destInput ||
      destInput.trim().length < 2 ||
      (selectedDest && destInput === selectedDest.name)
    ) {
      return [];
    }
    return rankSuggestions(destInput);
  }, [destInput, stops, selectedDest]);

  const resetRoutes = () => {
    setFastestSegments(null);
    setFewestTransfersSegments(null);
    setLessWalkingSegments(null);
    setMultimodalItineraries([]);
    setSelectedItineraryId(null);
    setRouteError(null);
    setHasQueried(false);
    setSelectedLeg(null);
    setSelectedLegCoach(null);
    setSelectedStreetLeg(null);
    setActiveGoItinerary(null);
    onStreetLegsChange?.([]);
    onFocusedRouteIdChange?.(null);
    onSelectLeg?.(null);
  };

  useEffect(() => {
    if (!pickedMapPoint) return;
    const label = `Map Pin (${pickedMapPoint.lat.toFixed(4)}, ${pickedMapPoint.lng.toFixed(4)})`;
    const ep: RouteEndpoint = {
      kind: 'pin',
      label,
      lat: pickedMapPoint.lat,
      lng: pickedMapPoint.lng,
    };
    if (pickedMapPoint.target === 'origin') {
      setSelectedOrigin(null);
      setOriginEndpoint(ep);
      setOriginInput(label);
      setShowOriginDropdown(false);
    } else {
      setSelectedDest(null);
      setDestEndpoint(ep);
      setDestInput(label);
      setShowDestDropdown(false);
    }
    resetRoutes();
  }, [pickedMapPoint]);

  const handleUseMyLocation = (target: 'origin' | 'dest') => {
    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      setGeoStatusMessage('Location services unavailable in this browser.');
      return;
    }
    setGeoStatusMessage('Locating...');
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setGeoStatusMessage(null);
        const ep: RouteEndpoint = {
          kind: 'gps',
          label: 'My Location',
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
        };
        if (target === 'origin') {
          setSelectedOrigin(null);
          setOriginEndpoint(ep);
          setOriginInput('My Location');
          setShowOriginDropdown(false);
        } else {
          setSelectedDest(null);
          setDestEndpoint(ep);
          setDestInput('My Location');
          setShowDestDropdown(false);
        }
        resetRoutes();
      },
      (err) => {
        setGeoStatusMessage(
          err.code === 1
            ? 'Location permission denied. Pick a station or drop a map pin.'
            : 'Unable to determine current location.'
        );
      },
      { enableHighAccuracy: true, timeout: 6000, maximumAge: 30000 }
    );
  };

  const handleSelectLeg = (leg: TransitLegDisplay, coach?: LegBoardingCoach | null) => {
    setSelectedStreetLeg(null);
    setSelectedLeg(leg);
    setSelectedLegCoach(coach ?? null);
    const routeIdStr = leg.routeId ? String(leg.routeId) : null;
    onFocusedRouteIdChange?.(routeIdStr);
    onSelectLeg?.(leg);
  };

  const handleSelectStreetLeg = (leg: StreetLegSpec) => {
    setSelectedLeg(null);
    setSelectedLegCoach(null);
    setSelectedStreetLeg(leg);
    onFocusedRouteIdChange?.(null);
    onSelectLeg?.(null);
  };

  const handleBackFromLegDetail = () => {
    setSelectedLeg(null);
    setSelectedLegCoach(null);
    setSelectedStreetLeg(null);
    onFocusedRouteIdChange?.(null);
    onSelectLeg?.(null);
  };

  const handleSelectGeocodeOrigin = (place: PlaceGeocodeItem) => {
    setSelectedOrigin(null);
    setOriginEndpoint({
      kind: 'geocode',
      label: place.name,
      lat: place.lat,
      lng: place.lng,
    });
    setOriginInput(place.name);
    setShowOriginDropdown(false);
    resetRoutes();
  };

  const handleSelectGeocodeDest = (place: PlaceGeocodeItem) => {
    setSelectedDest(null);
    setDestEndpoint({
      kind: 'geocode',
      label: place.name,
      lat: place.lat,
      lng: place.lng,
    });
    setDestInput(place.name);
    setShowDestDropdown(false);
    resetRoutes();
  };

  const handleSelectOrigin = (stop: StopItem) => {
    setSelectedOrigin(stop);
    setOriginEndpoint({
      kind: 'stop',
      label: stop.name,
      lat: stop.lat,
      lng: stop.lon,
      stopId: stop.id,
    });
    setOriginInput(stop.name);
    setShowOriginDropdown(false);
    resetRoutes();
  };

  const handleSelectDest = (stop: StopItem) => {
    setSelectedDest(stop);
    setDestEndpoint({
      kind: 'stop',
      label: stop.name,
      lat: stop.lat,
      lng: stop.lon,
      stopId: stop.id,
    });
    setDestInput(stop.name);
    setShowDestDropdown(false);
    resetRoutes();
  };

  const handleSwapStops = () => {
    const tempStop = selectedOrigin;
    const tempEndpoint = originEndpoint;
    const tempInput = originInput;
    setSelectedOrigin(selectedDest);
    setOriginEndpoint(destEndpoint);
    setOriginInput(destInput);
    setSelectedDest(tempStop);
    setDestEndpoint(tempEndpoint);
    setDestInput(tempInput);
    resetRoutes();
  };

  const handleApplyPreset = (origName: string, dstName: string) => {
    const o = stops.find((s) => s.name.toLowerCase().includes(origName.toLowerCase()));
    const d = stops.find((s) => s.name.toLowerCase().includes(dstName.toLowerCase()));
    if (o) {
      setSelectedOrigin(o);
      setOriginEndpoint({
        kind: 'stop',
        label: o.name,
        lat: o.lat,
        lng: o.lon,
        stopId: o.id,
      });
      setOriginInput(o.name);
    }
    if (d) {
      setSelectedDest(d);
      setDestEndpoint({
        kind: 'stop',
        label: d.name,
        lat: d.lat,
        lng: d.lon,
        stopId: d.id,
      });
      setDestInput(d.name);
    }
    resetRoutes();
  };

  // Monitor tab backgrounding and suspension during route query calculation
  useEffect(() => {
    let lastHidden = 0;

    const handleVisibilityChange = () => {
      if (typeof document === 'undefined') return;

      if (document.visibilityState === 'hidden') {
        lastHidden = Date.now();
      } else if (document.visibilityState === 'visible') {
        const suspendedMs = lastHidden > 0 ? Date.now() - lastHidden : 0;
        lastHidden = 0;

        if (isRouting) {
          routingWatchdogRef.current?.handleResume(suspendedMs);
        }
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [isRouting]);

  const activeOriginEndpoint: RouteEndpoint | null =
    originEndpoint ??
    (selectedOrigin
      ? {
          kind: 'stop',
          label: selectedOrigin.name,
          lat: selectedOrigin.lat,
          lng: selectedOrigin.lon,
          stopId: selectedOrigin.id,
        }
      : null);

  const activeDestEndpoint: RouteEndpoint | null =
    destEndpoint ??
    (selectedDest
      ? {
          kind: 'stop',
          label: selectedDest.name,
          lat: selectedDest.lat,
          lng: selectedDest.lon,
          stopId: selectedDest.id,
        }
      : null);

  const handleRoute = async (
    modeOverride?: 'now' | 'depart_at',
    timeOverride?: string,
    avoidStairsOverride?: boolean,
    includeBusOverride?: boolean,
    includeBikeOverride?: boolean
  ) => {
    if (!worker || !activeOriginEndpoint || !activeDestEndpoint || engineStatus !== 'ready') {
      if (engineStatus !== 'ready') {
        setRouteError(
          engineStatus === 'warming_up'
            ? 'Engine still loading — please wait.'
            : `Engine error: ${engineError || 'unknown'}. Try reopening the planner.`
        );
      } else if (!activeOriginEndpoint || !activeDestEndpoint) {
        setRouteError('Select both origin and destination.');
      }
      return;
    }

    const mode = modeOverride ?? departureMode;
    const time = timeOverride ?? departureTime;
    const stepFree = avoidStairsOverride ?? avoidStairs;
    const busAllowed = includeBusOverride ?? includeBus;
    const bikeAllowed = includeBikeOverride ?? includeBike;

    if (isRoutingRef.current) {
      pendingRouteRef.current = { mode, time };
      return;
    }

    isRoutingRef.current = true;
    setIsRouting(true);
    setFastestSegments(null);
    setFewestTransfersSegments(null);
    setLessWalkingSegments(null);
    setMultimodalItineraries([]);
    setSelectedItineraryId(null);
    setRouteError(null);
    setHasQueried(true);
    onStreetLegsChange?.([]);

    const watchdog = new RoutingQueryWatchdog(12_000, (reason) => {
      setIsRouting(false);
      isRoutingRef.current = false;
      setRouteError(reason);
    });
    routingWatchdogRef.current = watchdog;
    watchdog.start();

    const depSec = computeDepartureSeconds(mode, time);

    try {
      const mmResult = await planMultimodalRoutes({
        worker,
        origin: activeOriginEndpoint,
        destination: activeDestEndpoint,
        departureTimestamp: depSec,
        stops,
        stopsMap,
        engineStopsMap,
        getTimetableIndex,
        routesMap,
        patternsMap: patterns,
        reliabilitySummary,
        bikeDocks: bikeAllowed ? bikeDocks : [],
        outages,
        avoidStairs: stepFree,
        allowBus: busAllowed,
        includeLessWalking: true,
        activeSortProfile: activeProfile,
      });

      setFastestSegments(mmResult.fastestSegments);
      setFewestTransfersSegments(mmResult.fewestTransfersSegments);
      setLessWalkingSegments(mmResult.lessWalkingSegments);
      setMultimodalItineraries(mmResult.itineraries);
      const firstId = mmResult.itineraries[0]?.id ?? null;
      setSelectedItineraryId(firstId);
      onStreetLegsChange?.(collectActiveStreetLegs(mmResult.itineraries[0]));
      setRouteError(null);
      if (mmResult.itineraries.length > 0) {
        onRoutesFound?.();
      }
    } catch (err: any) {
      setRouteError(err?.message || 'Failed to compute routes');
    } finally {
      routingWatchdogRef.current?.stop();
      routingWatchdogRef.current = null;
      setIsRouting(false);
      isRoutingRef.current = false;

      if (pendingRouteRef.current) {
        const next = pendingRouteRef.current;
        pendingRouteRef.current = null;
        handleRoute(next.mode, next.time);
      }
    }
  };

  const rankedCards = useMemo(() => {
    if (activeProfile === 'less_walking') {
      if (!lessWalkingSegments || lessWalkingSegments.length === 0) return [];
      // Direct display for less_walking (no comparison dedup)
      return [createRankedItinerary(lessWalkingSegments, 'less_walking', ['less_walking'], false)];
    }
    return buildRankedItineraries(fastestSegments, fewestTransfersSegments, activeProfile);
  }, [fastestSegments, fewestTransfersSegments, lessWalkingSegments, activeProfile]);

  const {
    itineraries: hydratedItineraries,
    hydrationStatus,
    resolvedSelection,
  } = useRouteHydration(
    multimodalItineraries,
    {
      enabled: hasQueried && !isRouting && multimodalItineraries.length > 0,
      selectedItineraryId,
      stopNumToGtfsId: stopIdentityIndex.stopNumToGtfsId,
      onMissedTransitBoard: async (itinerary, requiredReadyTimestamp) => {
        if (!worker || itinerary.segments.length === 0) return null;
        const firstBoard = itinerary.segments[0].board_stop_id;
        const lastExit = itinerary.segments[itinerary.segments.length - 1].exit_stop_id;
        try {
          const { fastest } = await executeDualProfileRouting(
            worker,
            firstBoard,
            lastExit,
            requiredReadyTimestamp,
            {
              baseFlags:
                (avoidStairs ? ROUTING_FLAG_WHEELCHAIR_ACCESSIBLE : ROUTING_FLAG_NONE) |
                (includeBus ? ROUTING_FLAG_ALLOW_BUS : ROUTING_FLAG_NONE),
            }
          );
          if (!fastest || fastest.length === 0) return null;
          const oldDep = itinerary.segments[0].departure_time;
          const newDep = fastest[0].departure_time;
          return {
            ...itinerary,
            segments: fastest,
            resnappedNote:
              newDep > oldDep
                ? 'Adjusted transit departure after street-accurate walk timing.'
                : itinerary.resnappedNote,
          };
        } catch {
          return null;
        }
      },
    }
  );

  // Sync active itinerary street lines smoothly to MapLibre on Phase 2 swap (no camera reset)
  useEffect(() => {
    if (hydratedItineraries.length === 0) return;
    const active =
      hydratedItineraries.find((it) => it.id === selectedItineraryId) ??
      hydratedItineraries[0];
    onStreetLegsChange?.(collectActiveStreetLegs(active));
  }, [hydratedItineraries, selectedItineraryId]);

  const resolveStopByFavoriteOrStation = (
    stationId?: string,
    stopId?: number,
    name?: string
  ): StopItem | undefined => {
    if (stationId) {
      const bareId = stationId.replace(/^(?:stop:gtfs:|station:)/, '');
      const indexedNum =
        stopIdentityIndex.gtfsIdToStopNum.get(bareId) ??
        stopIdentityIndex.gtfsIdToStopNum.get(stationId);
      if (indexedNum !== undefined && stopsMap.has(indexedNum)) {
        return stopsMap.get(indexedNum);
      }
    }
    if (stopId !== undefined && stopsMap.has(stopId)) return stopsMap.get(stopId);
    if (name) {
      const lower = name.trim().toLowerCase();
      return stops.find((s) => s.name.toLowerCase() === lower);
    }
    return undefined;
  };

  useEffect(() => {
    if (!requestedStationDestination) return;
    const matched = resolveStopByFavoriteOrStation(
      requestedStationDestination.id,
      undefined,
      requestedStationDestination.name
    );
    if (matched) {
      handleSelectDest(matched);
      return;
    }
    setActiveGoItinerary(null);
    setDestInput(requestedStationDestination.name);
  }, [requestedStationDestination?.ts, stops.length]);

  const handleApplyFavorite = (fav: SavedFavorite) => {
    const matched =
      resolveFavoriteStop(fav, stopsMap, stopIdentityIndex) ??
      resolveStopByFavoriteOrStation(fav.gtfsStopId ?? fav.id, fav.legacyStopId, fav.name);
    if (matched) {
      handleSelectDest(matched);
      return;
    }
    setSelectedDest(null);
    setDestEndpoint(favoriteToEndpoint(fav, stopsMap, stopIdentityIndex));
    setDestInput(fav.name);
    setShowDestDropdown(false);
    resetRoutes();
  };

  const isDestFavorite = isFavoriteEndpoint(favorites, activeDestEndpoint, engineStopsMap);

  if (activeGoItinerary) {
    return (
      <div class="trip-planner-card">
        <LiveGoView
          itinerary={activeGoItinerary}
          originName={originInput || activeOriginEndpoint?.label || 'Origin'}
          destinationName={destInput || activeDestEndpoint?.label || 'Destination'}
          stopsMap={engineStopsMap}
          routesMap={routesMap}
          patternsMap={patterns}
          isOffline={!isOnline}
          onEndTrip={() => setActiveGoItinerary(null)}
          onInspectStation={onInspectStation}
        />
      </div>
    );
  }

  return (
    <div class="trip-planner-card">
      {/* Header & Engine Status */}
      <div class="trip-planner-header-row">
        <div class="trip-planner-title-group">
          <h2 class="trip-planner-title">Directions</h2>
          <p class="trip-planner-subtitle">Instant on-device routing across NYC</p>
        </div>
        <div class="trip-planner-status-bar">
          {engineStatus === 'warming_up' && (
            <div class="engine-status engine-status-warming">
              <span class="engine-dot engine-dot-pulse" />
              <span>Warming engine...</span>
            </div>
          )}
          {engineStatus === 'ready' && (
            <div class="engine-status engine-status-ready">
              <span class="engine-dot engine-dot-green" />
              <span>
                Offline Ready{' '}
                {loadTimeMs !== null && loadTimeMs > 0 && `(${loadTimeMs}ms)`}
              </span>
            </div>
          )}
          {engineStatus === 'error' && (
            <div class="engine-status engine-status-error">
              <span class="engine-dot engine-dot-red" />
              <span>{engineError || 'Engine error'}</span>
            </div>
          )}
        </div>
      </div>

      {/* City Picker / Pack Manager UI (Wave M5c) */}
      <CityPicker
        state={cityPickerState}
        onSelectCity={handleSelectCity}
        onRetry={loadCities}
      />

      {/* Saved Favorites Strip (1-tap destination shortcut) */}
      {favorites.length > 0 && (
        <div class="favorites-bar" aria-label="Saved favorites">
          {favorites.map((fav) => (
            <button
              key={fav.id}
              type="button"
              class="favorite-chip"
              onClick={() => handleApplyFavorite(fav)}
              title={`Directions to ${fav.name}`}
            >
              <span aria-hidden="true">★</span>
              <span class="favorite-chip-label">{fav.name}</span>
            </button>
          ))}
        </div>
      )}

      {/* Origin & Destination Inputs */}
      {/* Mode filter pills: Subway active for MVP, Bus disabled. Bike is a supplement toggle. */}
      <div class="mode-filter-pills">
        <button type="button" class="mode-pill mode-pill-active" disabled>
          🚇 Subway
        </button>
        <button
          type="button"
          class={`mode-pill ${includeBus ? 'mode-pill-active' : ''}`}
          title="Include buses (Beta: scheduled times)"
          onClick={() => {
            const next = !includeBus;
            setIncludeBus(next);
            if (activeOriginEndpoint && activeDestEndpoint && hasQueried) {
              void handleRoute(departureMode, departureTime, avoidStairs, next, includeBike);
            }
          }}
        >
          🚌 Bus{includeBus ? ' ✓' : ''} <span class="beta-label">Beta</span>
        </button>
        <button
          type="button"
          class={`mode-pill ${includeBike ? 'mode-pill-active' : ''}`}
          title="Include Citi Bike & E-Bike options"
          onClick={() => {
            const next = !includeBike;
            setIncludeBike(next);
            if (activeOriginEndpoint && activeDestEndpoint && hasQueried) {
              void handleRoute(departureMode, departureTime, avoidStairs, includeBus, next);
            }
          }}
        >
          🚲 Bike{includeBike ? ' ✓' : ''}
        </button>
      </div>
      <div class="trip-inputs-container">
        {/* Origin Input */}
        <div class="stop-input-group" ref={originContainerRef}>
          <label class="stop-input-label" htmlFor="origin-stop-input">
            <span class="stop-dot stop-dot-origin" />
            <span>Origin</span>
          </label>
          <div class="stop-input-wrapper">
            <input
              id="origin-stop-input"
              type="text"
              class="stop-text-input"
              placeholder="Where from? (e.g. Times Sq)"
              value={originInput}
              onInput={(e) => {
                const val = (e.target as HTMLInputElement).value;
                setOriginInput(val);
                setShowOriginDropdown(true);
                if (selectedOrigin && val !== selectedOrigin.name) {
                  setSelectedOrigin(null);
                  setOriginEndpoint(null);
                  resetRoutes();
                } else if (originEndpoint && val !== originEndpoint.label) {
                  setOriginEndpoint(null);
                  resetRoutes();
                }
              }}
              onFocus={() => setShowOriginDropdown(true)}
            />
            {originInput && (
              <button
                type="button"
                class="stop-clear-btn"
                onClick={() => {
                  setOriginInput('');
                  setSelectedOrigin(null);
                  setOriginEndpoint(null);
                  resetRoutes();
                }}
                aria-label="Clear origin"
              >
                ✕
              </button>
            )}
          </div>

          <div class="endpoint-quick-actions">
            <button
              type="button"
              class={`endpoint-action-chip ${originEndpoint?.kind === 'gps' ? 'endpoint-action-chip-active' : ''}`}
              onClick={() => handleUseMyLocation('origin')}
            >
              📍 My Location
            </button>
            {onRequestMapPick && (
              <button
                type="button"
                class={`endpoint-action-chip ${pinPickTarget === 'origin' ? 'endpoint-action-chip-active' : ''}`}
                onClick={() => onRequestMapPick(pinPickTarget === 'origin' ? null : 'origin')}
              >
                {pinPickTarget === 'origin' ? 'Tap map...' : '📌 Pick on map'}
              </button>
            )}
          </div>
          {geoStatusMessage && (
            <div class="street-advisory-note">{geoStatusMessage}</div>
          )}

          {showOriginDropdown &&
            (originSuggestions.length > 0 || originGeoSuggestions.length > 0) && (
              <div class="stop-autocomplete-dropdown" role="listbox">
                {originSuggestions.map((stop) => (
                  <button
                    key={stop.id}
                    type="button"
                    class="stop-suggestion-item"
                    role="option"
                    aria-selected={selectedOrigin?.id === stop.id}
                    onClick={() => handleSelectOrigin(stop)}
                  >
                    <span class="stop-suggestion-name">{stop.name}</span>
                    <span class="stop-suggestion-type">{stop.t === 'b' ? 'Bus stop' : 'Station'}</span>
                  </button>
                ))}
                {originGeoSuggestions.map((place) => (
                  <button
                    key={place.id}
                    type="button"
                    class="stop-suggestion-item place-suggestion-item"
                    role="option"
                    aria-selected={false}
                    onClick={() => handleSelectGeocodeOrigin(place)}
                  >
                    <span class="stop-suggestion-name">
                      {place.name}
                      {place.subtitle ? ` · ${place.subtitle}` : ''}
                    </span>
                    <span class="stop-suggestion-type">Place</span>
                  </button>
                ))}
              </div>
            )}
        </div>

        {/* Swap Button */}
        <div class="trip-swap-container">
          <button
            type="button"
            class="trip-swap-btn"
            onClick={handleSwapStops}
            title="Swap origin and destination"
            aria-label="Swap origin and destination"
          >
            ⇅
          </button>
        </div>

        {/* Destination Input */}
        <div class="stop-input-group" ref={destContainerRef}>
          <label class="stop-input-label" htmlFor="dest-stop-input">
            <span class="stop-dot stop-dot-dest" />
            <span>Destination</span>
          </label>
          <div class="stop-input-wrapper">
            <input
              id="dest-stop-input"
              type="text"
              class="stop-text-input"
              placeholder="Where to? (e.g. Atlantic Av)"
              value={destInput}
              onInput={(e) => {
                const val = (e.target as HTMLInputElement).value;
                setDestInput(val);
                setShowDestDropdown(true);
                if (selectedDest && val !== selectedDest.name) {
                  setSelectedDest(null);
                  setDestEndpoint(null);
                  resetRoutes();
                } else if (destEndpoint && val !== destEndpoint.label) {
                  setDestEndpoint(null);
                  resetRoutes();
                }
              }}
              onFocus={() => setShowDestDropdown(true)}
            />
            {destInput && (
              <button
                type="button"
                class="stop-clear-btn"
                onClick={() => {
                  setDestInput('');
                  setSelectedDest(null);
                  setDestEndpoint(null);
                  resetRoutes();
                }}
                aria-label="Clear destination"
              >
                ✕
              </button>
            )}
          </div>

          <div class="endpoint-quick-actions">
            {onRequestMapPick && (
              <button
                type="button"
                class={`endpoint-action-chip ${pinPickTarget === 'dest' ? 'endpoint-action-chip-active' : ''}`}
                onClick={() => onRequestMapPick(pinPickTarget === 'dest' ? null : 'dest')}
              >
                {pinPickTarget === 'dest' ? 'Tap map...' : '📌 Pick on map'}
              </button>
            )}
            {onToggleFavorite && activeDestEndpoint && activeDestEndpoint.kind !== 'gps' && (
              <button
                type="button"
                class={`endpoint-action-chip dest-save-btn ${isDestFavorite ? 'endpoint-action-chip-active' : ''}`}
                aria-pressed={isDestFavorite}
                onClick={() => {
                  const fav = endpointToFavorite(activeDestEndpoint, engineStopsMap);
                  if (fav) onToggleFavorite(fav);
                }}
              >
                {isDestFavorite ? '★ Saved' : '☆ Save Place'}
              </button>
            )}
          </div>

          {showDestDropdown &&
            (destSuggestions.length > 0 || destGeoSuggestions.length > 0) && (
              <div class="stop-autocomplete-dropdown" role="listbox">
                {destSuggestions.map((stop) => (
                  <button
                    key={stop.id}
                    type="button"
                    class="stop-suggestion-item"
                    role="option"
                    aria-selected={selectedDest?.id === stop.id}
                    onClick={() => handleSelectDest(stop)}
                  >
                    <span class="stop-suggestion-name">{stop.name}</span>
                    <span class="stop-suggestion-type">{stop.t === 'b' ? 'Bus stop' : 'Station'}</span>
                  </button>
                ))}
                {destGeoSuggestions.map((place) => (
                  <button
                    key={place.id}
                    type="button"
                    class="stop-suggestion-item place-suggestion-item"
                    role="option"
                    aria-selected={false}
                    onClick={() => handleSelectGeocodeDest(place)}
                  >
                    <span class="stop-suggestion-name">
                      {place.name}
                      {place.subtitle ? ` · ${place.subtitle}` : ''}
                    </span>
                    <span class="stop-suggestion-type">Place</span>
                  </button>
                ))}
              </div>
            )}
        </div>

        {/* Departure Timing & Query Modes (Leave now / Depart at - §12.3) */}
        <div class="trip-options-row">
          <div class="departure-control-group">
            <div class="departure-mode-selector" role="radiogroup" aria-label="Departure timing">
              <button
                type="button"
                role="radio"
                aria-checked={departureMode === 'now'}
                class={`dep-mode-btn dep-mode-now ${departureMode === 'now' ? 'dep-mode-active' : ''}`}
                onClick={() => {
                  setDepartureMode('now');
                  handleRoute('now');
                }}
              >
                <span class="dep-mode-icon">⚡</span>
                <span>Leave now</span>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={departureMode === 'depart_at'}
                class={`dep-mode-btn dep-mode-depart-at ${departureMode === 'depart_at' ? 'dep-mode-active' : ''}`}
                onClick={() => setDepartureMode('depart_at')}
              >
                <span class="dep-mode-icon">🕐</span>
                <span>Depart at</span>
              </button>
            </div>

            <div class="trip-time-selector" style={{ display: departureMode === 'depart_at' ? 'flex' : 'none' }}>
              <label class="trip-time-label" htmlFor="trip-dep-time">
                Time
              </label>
              <input
                id="trip-dep-time"
                type="time"
                class="trip-time-input"
                value={departureTime}
                onInput={(e) => {
                  const val = (e.target as HTMLInputElement).value;
                  setDepartureTime(val);
                  if (val) {
                    handleRoute('depart_at', val);
                  }
                }}
                onChange={(e) => {
                  const val = (e.target as HTMLInputElement).value;
                  setDepartureTime(val);
                  if (val) {
                    handleRoute('depart_at', val);
                  }
                }}
              />
            </div>
          </div>

          <div class="quick-presets-group">
            <button
              type="button"
              class="step-free-toggle-btn"
              aria-pressed={avoidStairs}
              onClick={() => {
                const next = !avoidStairs;
                setAvoidStairs(next);
                if (activeOriginEndpoint && activeDestEndpoint && hasQueried) {
                  void handleRoute(departureMode, departureTime, next);
                }
              }}
            >
              <span>♿</span>
              <span>Avoid Stairs</span>
            </button>
            <button
              type="button"
              class="quick-preset-btn"
              onClick={() => handleApplyPreset('Times Sq', 'Atlantic Av')}
            >
              Times Sq ➔ Atlantic Av
            </button>
          </div>
        </div>

        {/* Confident Primary Action Button */}
        <button
          type="button"
          class="installer-primary-btn trip-route-btn"
          disabled={
            !activeOriginEndpoint ||
            !activeDestEndpoint ||
            (activeOriginEndpoint.kind === 'stop' &&
              activeDestEndpoint.kind === 'stop' &&
              activeOriginEndpoint.stopId === activeDestEndpoint.stopId) ||
            engineStatus !== 'ready' ||
            isRouting
          }
          onClick={() => handleRoute(departureMode, departureTime)}
        >
          {isRouting ? (
            <span class="btn-spinner-content">
              <span class="btn-spinner" />
              <span>Finding routes...</span>
            </span>
          ) : (
            <span class="btn-primary-content">
              <span>Find Routes</span>
              <svg viewBox="0 0 20 20" width="16" height="16" fill="currentColor" aria-hidden="true">
                <path fill-rule="evenodd" d="M10.293 3.293a1 1 0 011.414 0l6 6a1 1 0 010 1.414l-6 6a1 1 0 01-1.414-1.414L14.586 11H3a1 1 0 110-2h11.586l-4.293-4.293a1 1 0 010-1.414z" clip-rule="evenodd" />
              </svg>
            </span>
          )}
        </button>
      </div>

      {/* Screen 4B Route Comparison & Profile Cards OR Leg Detail View (Wave T2 + Street Steps) */}
      {selectedLeg || selectedStreetLeg ? (
        <LegDetailView
          leg={selectedLeg}
          streetLeg={selectedStreetLeg}
          boardingCoach={selectedLegCoach}
          routesMap={routesMap}
          stopsMap={engineStopsMap}
          outages={outages}
          onBack={handleBackFromLegDetail}
        />
      ) : (
        <>
          {hydrationStatus === 'hydrating' && hydratedItineraries.length > 0 && (
            <div class="street-leg-inline-meta" style={{ padding: '4px 0' }}>
              Refining street-level walking & bike geometry...
            </div>
          )}
          {resolvedSelection.didFallback && resolvedSelection.notice && (
            <div class="street-leg-inline-meta" role="status" style={{ padding: '4px 0' }}>
              {resolvedSelection.notice}
            </div>
          )}
          <RouteComparisonView
            rankedCards={rankedCards}
            multimodalItineraries={hydratedItineraries}
            selectedItineraryId={selectedItineraryId}
            onSelectItinerary={(it) => {
              setSelectedItineraryId(it.id);
              onStreetLegsChange?.(collectActiveStreetLegs(it));
            }}
            activeProfile={activeProfile}
            onSelectProfile={(prof) => {
              setActiveProfile(prof);
              const match = hydratedItineraries.find(
                (it) => it.profile === prof || it.profiles.includes(prof)
              );
              if (match) {
                setSelectedItineraryId(match.id);
                onStreetLegsChange?.(collectActiveStreetLegs(match));
              }
            }}
            stopsMap={engineStopsMap}
            routesMap={routesMap}
            isRouting={isRouting}
            routeError={routeError}
            hasQueried={hasQueried}
            patternsMap={patterns}
            onSelectLeg={handleSelectLeg}
            onSelectStreetLeg={handleSelectStreetLeg}
            onStartGo={(it) => {
              setSelectedItineraryId(it.id);
              onStreetLegsChange?.(collectActiveStreetLegs(it));
              setActiveGoItinerary(it);
            }}
          />
        </>
      )}
    </div>
  );
}
