import type {
  BikeDock,
  Coordinates,
  DeltaReliabilitySummary,
  EquipmentOutage,
  PlaceGeocodeItem,
  StreetLegHydrationResult,
  StreetProvider,
  StreetRouteMode,
} from '../types/streetRouting.ts';

export interface HealthResponse {
  ok: true;
  city?: string;
  timestamp?: number;
  streetRoutingProvider?: StreetProvider;
}

export interface CitiBikeFeedResponse {
  source: 'live-gbfs' | 'cached-snapshot';
  updatedAt: number;
  docks: BikeDock[];
}

export interface MtaOutagesFeedResponse {
  source: 'live-mta-ene' | 'offline-fallback';
  updatedAt: number;
  outages: EquipmentOutage[];
}

export interface ServiceAlertItem {
  id: string;
  routeIds: string[];
  header: string;
  description?: string;
  severity: 'info' | 'warning' | 'severe';
  effect?: string;
  activePeriodStart?: number;
  activePeriodEnd?: number;
}

export interface MtaAlertsFeedResponse {
  source: 'live-mta-alerts' | 'offline-fallback';
  updatedAt: number;
  alerts: ServiceAlertItem[];
}

export interface GeocodePlaceResult extends PlaceGeocodeItem {
  borough?: string;
}

export interface GeocodeSearchResponse {
  results: GeocodePlaceResult[];
  error?: string;
}

export interface StreetLegRequest {
  key: string;
  mode: StreetRouteMode;
  from: Coordinates;
  to: Coordinates;
  fromSnapId?: string;
  toSnapId?: string;
  avoidStairs?: boolean;
  timeMinutes?: number;
}

export interface StreetRouteBatchRequest {
  legs: StreetLegRequest[];
}

export interface StreetRouteBatchResponse {
  results: Record<string, StreetLegHydrationResult>;
  provider: StreetProvider;
  partial?: boolean;
}

export type DeltaResponse = DeltaReliabilitySummary;
