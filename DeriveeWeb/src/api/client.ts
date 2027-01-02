import type {
  CitiBikeFeedResponse,
  DeltaResponse,
  GeocodeSearchResponse,
  MtaAlertsFeedResponse,
  MtaOutagesFeedResponse,
  StreetRouteBatchRequest,
  StreetRouteBatchResponse,
} from './contracts.ts';
import type { PlaceGeocodeItem } from '../types/streetRouting.ts';

async function getJson<T>(url: string, signal?: AbortSignal): Promise<T | null> {
  try {
    const res = await fetch(url, { signal });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

export function fetchLiveCitiBike(
  signal?: AbortSignal
): Promise<CitiBikeFeedResponse | null> {
  return getJson<CitiBikeFeedResponse>('/api/live/citibike', signal);
}

export function fetchLiveMtaOutages(
  signal?: AbortSignal
): Promise<MtaOutagesFeedResponse | null> {
  return getJson<MtaOutagesFeedResponse>('/api/live/ene', signal);
}

export function fetchLiveMtaAlerts(
  signal?: AbortSignal
): Promise<MtaAlertsFeedResponse | null> {
  return getJson<MtaAlertsFeedResponse>('/api/live/alerts', signal);
}

export async function searchOnlinePlaces(
  query: string,
  signal?: AbortSignal
): Promise<PlaceGeocodeItem[]> {
  const trimmed = query.trim();
  if (trimmed.length < 2) return [];
  const data = await getJson<GeocodeSearchResponse>(
    `/api/places/geocode?q=${encodeURIComponent(trimmed)}`,
    signal
  );
  if (!Array.isArray(data?.results)) return [];
  return data.results.map((r) => ({
    id: r.id,
    name: r.name,
    subtitle: r.subtitle || r.borough || 'New York Metro',
    lat: r.lat,
    lng: r.lng,
    source: 'geocode' as const,
  }));
}

export async function fetchStreetRoutesBatch(
  payload: StreetRouteBatchRequest,
  signal?: AbortSignal
): Promise<StreetRouteBatchResponse | null> {
  if (!payload.legs.length) return null;
  try {
    const res = await fetch('/api/route/street', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    });
    if (!res.ok) return null;
    return (await res.json()) as StreetRouteBatchResponse;
  } catch {
    return null;
  }
}

export function fetchDeltaReliability(
  city: string = 'nyc',
  signal?: AbortSignal
): Promise<DeltaResponse | null> {
  return getJson<DeltaResponse>(
    `/api/delta?city=${encodeURIComponent(city)}`,
    signal
  );
}
