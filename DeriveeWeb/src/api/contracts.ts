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

export interface GeocodeSearchResponse {
  results: Array<PlaceGeocodeItem & { borough?: string }>;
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
