import { parseMtaEquipmentOutages } from '../../../src/routing/accessibility.ts';
import type { BikeDock, EquipmentOutage, PlaceGeocodeItem } from '../../../src/types/streetRouting.ts';

const CITIBIKE_INFO_URL =
  'https://gbfs.citibikenyc.com/gbfs/en/station_information.json';
const CITIBIKE_STATUS_URL =
  'https://gbfs.citibikenyc.com/gbfs/en/station_status.json';
const MTA_ENE_URL =
  'https://api-endpoint.mta.info/Dataservice/mtagtfsfeeds/nyct%2Fnyct_ene.json';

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

let citiBikeCache: { expiresAt: number; data: CitiBikeFeedResponse } | null = null;
let eneCache: { expiresAt: number; data: MtaOutagesFeedResponse } | null = null;

async function fetchWithTimeout(
  url: string,
  timeoutMs: number,
  fetchFn: typeof fetch,
  headers?: Record<string, string>
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchFn(url, { signal: controller.signal, headers });
  } finally {
    clearTimeout(timer);
  }
}

export async function getLiveCitiBikeDocks(
  fetchFn: typeof fetch = fetch,
  options?: { bypassCache?: boolean }
): Promise<CitiBikeFeedResponse> {
  const now = Date.now();
  if (!options?.bypassCache && citiBikeCache && citiBikeCache.expiresAt > now) {
    return citiBikeCache.data;
  }

  try {
    const [infoRes, statusRes] = await Promise.all([
      fetchWithTimeout(CITIBIKE_INFO_URL, 3500, fetchFn),
      fetchWithTimeout(CITIBIKE_STATUS_URL, 3500, fetchFn),
    ]);

    if (!infoRes.ok || !statusRes.ok) {
      throw new Error('GBFS non-200');
    }

    const infoJson = (await infoRes.json()) as {
      data?: {
        stations?: Array<{
          station_id: string;
          name: string;
          lat: number;
          lon: number;
          capacity?: number;
        }>;
      };
    };
    const statusJson = (await statusRes.json()) as {
      data?: {
        stations?: Array<{
          station_id: string;
          num_bikes_available?: number;
          num_ebikes_available?: number;
          num_docks_available?: number;
          is_installed?: number;
          is_renting?: number;
          is_returning?: number;
        }>;
      };
    };

    const statusById = new Map(
      (statusJson.data?.stations ?? []).map((s) => [s.station_id, s])
    );

    const docks: BikeDock[] = (infoJson.data?.stations ?? [])
      .map((info): BikeDock | null => {
        const st = statusById.get(info.station_id);
        if (!st) return null;
        if (st.is_installed === 0 || (st.is_renting === 0 && st.is_returning === 0)) {
          return null;
        }
        if ((info.capacity ?? 0) <= 0) {
          return null;
        }
        if (
          info.lat < 40.62 ||
          info.lat > 40.90 ||
          info.lon < -74.08 ||
          info.lon > -73.82
        ) {
          return null;
        }
        const ebikes = st.num_ebikes_available ?? 0;
        const totalBikes = st.num_bikes_available ?? 0;
        return {
          id: `gbfs-${info.station_id}`,
          name: info.name,
          lat: info.lat,
          lng: info.lon,
          capacity: info.capacity ?? 35,
          bikesAvailable: Math.max(0, totalBikes - ebikes),
          ebikesAvailable: ebikes,
          docksAvailable: st.num_docks_available ?? 0,
          isRenting: st.is_renting !== 0,
          isReturning: st.is_returning !== 0,
          isLive: true,
          lastUpdated: now,
        };
      })
      .filter((x): x is BikeDock => x !== null);

    if (docks.length === 0) {
      throw new Error('Empty GBFS response');
    }

    const payload: CitiBikeFeedResponse = {
      source: 'live-gbfs',
      updatedAt: now,
      docks,
    };
    citiBikeCache = { expiresAt: now + 30_000, data: payload };
    return payload;
  } catch {
    const staleDocks = citiBikeCache?.data.docks ?? [];
    const fallback: CitiBikeFeedResponse = {
      source: 'cached-snapshot',
      updatedAt: now,
      docks: staleDocks,
    };
    if (!options?.bypassCache) {
      citiBikeCache = { expiresAt: now + 15_000, data: fallback };
    }
    return fallback;
  }
}

const GEOCODE_CACHE_TTL_SEC = 300;
export const GEOCODE_USER_AGENT =
  'DeriveeWebPWA/1.0 (https://derivee.app; transit-navigator)';

const NOMINATIM_CATEGORY_SKIP = new Set([
  'yes',
  'house',
  'building',
  'residential',
  'street',
  'road',
  'unclassified',
  'tertiary',
  'secondary',
  'primary',
]);

export function formatNominatimCategory(raw?: string): string | null {
  if (!raw) return null;
  const norm = raw.toLowerCase();
  if (NOMINATIM_CATEGORY_SKIP.has(norm)) return null;
  return norm
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function getEdgeCache(override?: Cache | null): Cache | null {
  if (override !== undefined) return override;
  try {
    return (caches as unknown as { default?: Cache })?.default ?? null;
  } catch {
    return null;
  }
}

function buildGeocodeCacheRequest(normalizedQuery: string): Request {
  return new Request(
    `https://cache.derivee.internal/geocode/${encodeURIComponent(normalizedQuery)}`
  );
}

export async function searchNycPlacesGeocode(
  rawQuery: string,
  fetchFn: typeof fetch = fetch,
  options?: { bypassCache?: boolean; cache?: Cache | null }
): Promise<GeocodeSearchResponse> {
  const q = rawQuery.trim();
  if (q.length < 2 || q.length > 100) {
    return {
      error: 'Query must be between 2 and 100 characters',
      results: [],
    };
  }

  const normalizedQuery = q.toLowerCase().replace(/\s+/g, ' ');
  const edgeCache = getEdgeCache(options?.cache);
  const cacheReq = buildGeocodeCacheRequest(normalizedQuery);

  if (!options?.bypassCache && edgeCache) {
    try {
      const hit = await edgeCache.match(cacheReq);
      if (hit) {
        return (await hit.json()) as GeocodeSearchResponse;
      }
    } catch {
      // Ignore cache read failures and proceed to upstream fetch
    }
  }

  try {
    const params = new URLSearchParams({
      q,
      format: 'jsonv2',
      addressdetails: '1',
      limit: '5',
      countrycodes: 'us',
      viewbox: '-74.26,40.92,-73.70,40.48',
      bounded: '1',
    });
    const url = `https://nominatim.openstreetmap.org/search?${params.toString()}`;
    const upstream = await fetchWithTimeout(url, 3200, fetchFn, {
      'User-Agent': GEOCODE_USER_AGENT,
      Accept: 'application/json',
    });
    if (!upstream.ok) {
      return { results: [] };
    }
    const rows = (await upstream.json()) as Array<{
      place_id: number;
      display_name: string;
      name?: string;
      type?: string;
      category?: string;
      lat: string;
      lon: string;
      address?: {
        house_number?: string;
        road?: string;
        neighbourhood?: string;
        suburb?: string;
        borough?: string;
        city?: string;
      };
    }>;

    const results = rows
      .map((row) => {
        const lat = Number(row.lat);
        const lng = Number(row.lon);
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
        const parts = row.display_name.split(',').map((s) => s.trim());
        const street = [row.address?.house_number, row.address?.road]
          .filter(Boolean)
          .join(' ');
        const catLabel =
          formatNominatimCategory(row.type) ??
          formatNominatimCategory(row.category);
        const areaLabel =
          row.address?.neighbourhood ||
          row.address?.suburb ||
          row.address?.borough ||
          parts[2] ||
          'NYC';
        const subtitle =
          catLabel && street
            ? `${catLabel} · ${street}`
            : street
              ? `${street} · ${areaLabel}`
              : catLabel
                ? `${catLabel} · ${areaLabel}`
                : parts.slice(1, 3).join(', ') || 'New York Metro';
        return {
          id: `geo-${row.place_id}`,
          name: row.name || parts[0] || q,
          subtitle,
          borough: row.address?.borough || row.address?.suburb || parts[2] || 'NYC',
          lat,
          lng,
          source: 'geocode' as const,
        };
      })
      .filter((x): x is NonNullable<typeof x> => Boolean(x));

    const payload: GeocodeSearchResponse = { results };
    if (edgeCache) {
      try {
        await edgeCache.put(
          cacheReq,
          new Response(JSON.stringify(payload), {
            status: 200,
            headers: {
              'Content-Type': 'application/json',
              'Cache-Control': `public, max-age=${GEOCODE_CACHE_TTL_SEC}`,
            },
          })
        );
      } catch {
        // Ignore cache write failures
      }
    }

    return payload;
  } catch {
    return { results: [] };
  }
}

export async function getLiveMtaEquipmentOutages(
  fetchFn: typeof fetch = fetch,
  options?: { bypassCache?: boolean }
): Promise<MtaOutagesFeedResponse> {
  const now = Date.now();
  if (!options?.bypassCache && eneCache && eneCache.expiresAt > now) {
    return eneCache.data;
  }

  try {
    const res = await fetchWithTimeout(MTA_ENE_URL, 3500, fetchFn, {
      Accept: 'application/json',
    });
    if (!res.ok) {
      throw new Error(`MTA ENE HTTP ${res.status}`);
    }
    const raw = await res.json();
    const outages = parseMtaEquipmentOutages(raw);
    const payload: MtaOutagesFeedResponse = {
      source: 'live-mta-ene',
      updatedAt: now,
      outages,
    };
    eneCache = { expiresAt: now + 60_000, data: payload };
    return payload;
  } catch {
    const fallback: MtaOutagesFeedResponse = {
      source: 'offline-fallback',
      updatedAt: now,
      outages: eneCache?.data.outages ?? [],
    };
    if (!options?.bypassCache) {
      eneCache = { expiresAt: now + 30_000, data: fallback };
    }
    return fallback;
  }
}
