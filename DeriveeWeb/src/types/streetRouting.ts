import type { RankedItinerary, RoutingSegment } from './routing.ts';

export interface Coordinates {
  lat: number;
  lng: number;
}

export type StreetRouteMode = 'walk' | 'bike' | 'ebike';

export type StreetProvider =
  | 'stadia_valhalla'
  | 'self_hosted_valhalla'
  | 'ors_heigit'
  | 'fallback_grid';

export interface StreetManeuver {
  instruction: string;
  streetName?: string;
  distanceMeters: number;
  durationSec: number;
  /** [lng, lat] */
  coordinate: [number, number];
  type?: string;
}

export interface StreetLegHydrationResult {
  key: string;
  status: 'ok' | 'no_path' | 'fallback';
  provider: StreetProvider;
  distanceMeters: number;
  durationSec: number;
  /** Array of [lng, lat] points */
  coordinates: Array<[number, number]>;
  steps: StreetManeuver[];
  advisory?: string;
  cached?: boolean;
}

export interface BikeDock {
  id: string;
  name: string;
  lat: number;
  lng: number;
  capacity: number;
  bikesAvailable: number;
  ebikesAvailable: number;
  docksAvailable: number;
  isRenting?: boolean;
  isReturning?: boolean;
  isLive?: boolean;
  lastUpdated?: number;
}

export interface DockGateResult {
  gateScore: number;
  gPick: number;
  gDrop: number;
  feasible: boolean;
}

export interface RouteEndpoint {
  kind: 'stop' | 'gps' | 'pin' | 'geocode';
  label: string;
  lat: number;
  lng: number;
  stopId?: number;
}

export interface StreetLegSpec {
  id: string;
  kind: 'access' | 'transfer' | 'egress' | 'direct';
  mode: StreetRouteMode;
  fromName: string;
  toName: string;
  fromCoord: Coordinates;
  toCoord: Coordinates;
  fromSnapId?: string;
  toSnapId?: string;
  /** Unix epoch seconds */
  departureTime: number;
  /** Unix epoch seconds */
  arrivalTime: number;
  durationSeconds: number;
  distanceMeters: number;
  /** Array of [lng, lat] points */
  coordinates: Array<[number, number]>;
  steps: StreetManeuver[];
  hydrationStatus: 'heuristic' | 'snapped' | 'offline';
  streetProvider: StreetProvider;
  avoidStairs?: boolean;
  advisory?: string;
  bikeVariant?: 'classic' | 'ebike';
  estimatedCostUsd?: number;
  pickupDock?: {
    id: string;
    name: string;
    bikes: number;
    ebikes: number;
    gateScore: number;
  };
  dropoffDock?: {
    id: string;
    name: string;
    docks: number;
    gateScore: number;
  };
}

export type MultimodalParetoTag =
  | 'Direct Walk'
  | 'Fastest'
  | 'Fastest transit'
  | 'Fewest Transfers'
  | 'Less Walking'
  | 'Citi Bike'
  | 'E-Bike';

export interface EquipmentOutage {
  equipmentId: string;
  stationName: string;
  normalizedStation: string;
  borough: string;
  equipmentType: 'EL' | 'ES';
  serving: string;
  reason: string;
  estimatedReturn: string | null;
  matchedStopIds: number[];
}

export type TrainCarZone = 'front' | 'middle' | 'rear';

export interface LegBoardingCoach {
  /** Index of the transit leg (0-based among non-transfer transit legs matching `legModel.legIndex`) */
  legIndex: number;
  carZone: TrainCarZone;
  carLabel: string;
  carRange: string;
  transferNote?: string;
  transferKind?: 'cross-platform' | 'stairs' | 'escalator' | 'passageway';
  bestExitLabel?: string;
  bestExitDistanceM?: number;
}

export interface MultimodalItinerary extends RankedItinerary {
  paretoTag?: MultimodalParetoTag;
  accessLeg?: StreetLegSpec;
  egressLeg?: StreetLegSpec;
  directLeg?: StreetLegSpec;
  /** Keyed by index into `segments` for outdoor transfer street geometry */
  transferStreetLegs?: Record<number, StreetLegSpec>;
  totalWalkMinutes: number;
  totalBikeMinutes: number;
  usesBikeShare: boolean;
  hydrationState: 'heuristic' | 'hydrating' | 'snapped' | 'offline';
  resnappedNote?: string;
  estimatedCostUsd?: number;
  /** Empirical reliability summary score (0-100) from Observer deltas when available */
  reliabilityOnTimePct?: number;
  reliabilitySampleCount?: number;
  /** Active elevator/escalator outage warnings affecting stops on this itinerary */
  accessibilityWarnings?: EquipmentOutage[];
  /** Per-transit-leg boarding car & best exit hints keyed by non-transfer legIndex */
  boardingCoachByLegIndex?: Record<number, LegBoardingCoach>;
  /** Crisp 1-line summary for itinerary comparison cards */
  boardingHeadline?: string | null;
}

export interface CandidateStopItem {
  stop_id: number;
  distance_meters: number;
  walk_duration_sec: number;
  latitude: number;
  longitude: number;
  flags: number;
  shade_percentage: number;
  pet_index_celsius: number;
}

export interface PlaceGeocodeItem {
  id: string;
  name: string;
  subtitle: string;
  lat: number;
  lng: number;
  source: 'stop' | 'geocode';
  stopId?: number;
}

export interface RouteReliabilityEntry {
  on_time_pct: number;
  median_delay_sec: number;
  p90_delay_sec: number;
  ewt_seconds: number;
  sample_count: number;
}

export interface DeltaReliabilitySummary {
  city: string;
  generated_at: number;
  window_days: number;
  routes: Record<string, RouteReliabilityEntry>;
}

export interface TransitResnapRequest {
  segment: RoutingSegment;
  segmentIndex: number;
  requiredReadyTimestamp: number;
}

export interface TransitResnapResponse {
  departureTime: number;
  arrivalTime: number;
}
