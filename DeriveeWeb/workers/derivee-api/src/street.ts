import {
  computeOfflineStreetLeg,
  makeStreetLegCacheKey,
  streetDurationSeconds,
} from '../../../src/routing/streetRouting.ts';
import type {
  Coordinates,
  StreetLegHydrationResult,
  StreetManeuver,
  StreetProvider,
  StreetRouteMode,
} from '../../../src/types/streetRouting.ts';

export interface StreetRoutingEnv {
  STADIA_API_KEY?: string;
  VALHALLA_BASE_URL?: string;
  VALHALLA_API_KEY?: string;
  VALHALLA_AUTH_HEADER?: string;
  ORS_API_KEY?: string;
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

export interface StreetRouteBatchResponse {
  results: Record<string, StreetLegHydrationResult>;
  provider: StreetProvider;
  partial?: boolean;
}

const MAX_CACHE_ENTRIES = 10_000;
const CACHE_TTL_SEC = 30 * 60;
const PER_LEG_TIMEOUT_MS = 900;

/** West 59th St to Battery Park Hudson River Greenway polygon (NYC Parks e-bike exclusion zone) */
const HUDSON_GREENWAY_EBIKE_EXCLUSION: Array<Array<[number, number]>> = [
  [
    [-74.0172, 40.7038],
    [-74.0148, 40.7038],
    [-74.0098, 40.7355],
    [-74.0052, 40.7575],
    [-73.9942, 40.7722],
    [-73.9972, 40.7734],
    [-74.0085, 40.7582],
    [-74.0132, 40.7358],
    [-74.0172, 40.7038],
  ],
];

const memoryCache = new Map<string, { expiresAt: number; value: StreetLegHydrationResult }>();

function getMemoryCached(key: string, nowMs: number): StreetLegHydrationResult | null {
  const entry = memoryCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= nowMs) {
    memoryCache.delete(key);
    return null;
  }
  memoryCache.delete(key);
  memoryCache.set(key, entry);
  return entry.value;
}

function setMemoryCached(
  key: string,
  value: StreetLegHydrationResult,
  nowMs: number
): void {
  if (memoryCache.has(key)) {
    memoryCache.delete(key);
  } else if (memoryCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = memoryCache.keys().next().value;
    if (oldest !== undefined) memoryCache.delete(oldest);
  }
  memoryCache.set(key, { expiresAt: nowMs + CACHE_TTL_SEC * 1000, value });
}

async function readEdgeCache(
  canonicalKey: string,
  nowMs: number
): Promise<StreetLegHydrationResult | null> {
  try {
    const edgeCache = (caches as unknown as { default?: Cache })?.default;
    if (edgeCache) {
      const req = new Request(
        `https://cache.derivee.internal/street/${encodeURIComponent(canonicalKey)}`
      );
      const hit = await edgeCache.match(req);
      if (hit) {
        return (await hit.json()) as StreetLegHydrationResult;
      }
    }
  } catch {
    // Fallback to isolate memory LRU in non-CF test runtimes
  }
  return getMemoryCached(canonicalKey, nowMs);
}

async function writeEdgeCache(
  canonicalKey: string,
  value: StreetLegHydrationResult,
  nowMs: number
): Promise<void> {
  setMemoryCached(canonicalKey, value, nowMs);
  try {
    const edgeCache = (caches as unknown as { default?: Cache })?.default;
    if (edgeCache) {
      const req = new Request(
        `https://cache.derivee.internal/street/${encodeURIComponent(canonicalKey)}`
      );
      const res = new Response(JSON.stringify(value), {
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': `public, max-age=${CACHE_TTL_SEC}`,
        },
      });
      await edgeCache.put(req, res);
    }
  } catch {
    // Non-fatal outside Workers runtime
  }
}

/** Decode Valhalla precision-6 encoded polyline into GeoJSON [lng, lat][] */
export function decodePolyline6(encoded: string): Array<[number, number]> {
  const coords: Array<[number, number]> = [];
  let index = 0;
  let lat = 0;
  let lng = 0;

  while (index < encoded.length) {
    let b: number;
    let shift = 0;
    let result = 0;
    do {
      b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20 && index < encoded.length);
    const dLat = (result & 1) !== 0 ? ~(result >> 1) : result >> 1;
    lat += dLat;

    shift = 0;
    result = 0;
    do {
      b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20 && index < encoded.length);
    const dLng = (result & 1) !== 0 ? ~(result >> 1) : result >> 1;
    lng += dLng;

    coords.push([Number((lng / 1e6).toFixed(6)), Number((lat / 1e6).toFixed(6))]);
  }
  return coords;
}

export function isValidNycCoord(lat: unknown, lng: unknown): boolean {
  return (
    typeof lat === 'number' &&
    typeof lng === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= 40.45 &&
    lat <= 41.05 &&
    lng >= -74.35 &&
    lng <= -73.6
  );
}

export function isValidStreetMode(mode: unknown): mode is StreetRouteMode {
  return mode === 'walk' || mode === 'bike' || mode === 'ebike';
}

export function getConfiguredStreetProvider(env: StreetRoutingEnv): StreetProvider {
  if (env.VALHALLA_BASE_URL?.trim()) return 'self_hosted_valhalla';
  if (env.STADIA_API_KEY?.trim()) return 'stadia_valhalla';
  if (env.ORS_API_KEY?.trim()) return 'ors_heigit';
  return 'fallback_grid';
}

function buildValhallaEndpoint(rawBase: string): string {
  const clean = rawBase.replace(/\/+$/, '');
  return clean.endsWith('/route') ? clean : `${clean}/route`;
}

async function fetchJsonWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  fetchFn: typeof fetch
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchFn(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function queryValhallaLeg(
  leg: StreetLegRequest,
  canonicalKey: string,
  env: StreetRoutingEnv,
  fetchFn: typeof fetch
): Promise<StreetLegHydrationResult | null> {
  const selfHostedBase = env.VALHALLA_BASE_URL?.trim();
  const selfHostedKey = env.VALHALLA_API_KEY?.trim();
  const selfHostedAuthHeader = env.VALHALLA_AUTH_HEADER?.trim();
  const stadiaKey = env.STADIA_API_KEY?.trim();

  let endpoint: string;
  let provider: StreetProvider;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };

  if (selfHostedBase) {
    endpoint = buildValhallaEndpoint(selfHostedBase);
    provider = 'self_hosted_valhalla';
    if (selfHostedKey) {
      if (selfHostedAuthHeader && selfHostedAuthHeader.toLowerCase() !== 'authorization') {
        headers[selfHostedAuthHeader] = selfHostedKey;
      } else {
        headers.Authorization = selfHostedKey.startsWith('Bearer ')
          ? selfHostedKey
          : `Bearer ${selfHostedKey}`;
      }
    }
  } else if (stadiaKey) {
    endpoint = `https://api.stadiamaps.com/route/v1?api_key=${encodeURIComponent(stadiaKey)}`;
    provider = 'stadia_valhalla';
  } else {
    return null;
  }

  const isWalk = leg.mode === 'walk';
  const isEBike = leg.mode === 'ebike';

  const body: Record<string, unknown> = {
    locations: [
      { lat: leg.from.lat, lon: leg.from.lng },
      { lat: leg.to.lat, lon: leg.to.lng },
    ],
    costing: isWalk ? 'pedestrian' : 'bicycle',
    units: 'kilometers',
    costing_options: isWalk
      ? {
          pedestrian: {
            walking_speed: 4.7,
            walkway_factor: 0.9,
            alley_factor: 1.8,
            step_penalty: leg.avoidStairs ? 25 : 0,
            use_ferry: 0,
          },
        }
      : {
          bicycle: {
            bicycle_type: 'City',
            cycling_speed: isEBike ? 20.5 : 15.5,
            use_roads: isEBike ? 0.35 : 0.25,
            avoid_bad_surfaces: 0.5,
            use_hills: isEBike ? 0.85 : 0.45,
            use_ferry: 0,
          },
        },
  };

  if (isEBike) {
    body.exclude_polygons = HUDSON_GREENWAY_EBIKE_EXCLUSION;
  }

  try {
    const res = await fetchJsonWithTimeout(
      endpoint,
      {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      },
      PER_LEG_TIMEOUT_MS,
      fetchFn
    );

    if (res.status === 400 || res.status === 422) {
      const errBody = (await res.json().catch(() => ({}))) as { error_code?: number };
      if (errBody.error_code === 171 || errBody.error_code === 442) {
        return {
          key: canonicalKey,
          status: 'no_path',
          provider,
          distanceMeters: 0,
          durationSec: 0,
          coordinates: [],
          steps: [],
        };
      }
      return null;
    }

    if (!res.ok) return null;

    const json = (await res.json()) as {
      trip?: {
        legs?: Array<{
          shape?: string;
          summary?: { length?: number; time?: number };
          maneuvers?: Array<{
            instruction?: string;
            street_names?: string[];
            length?: number;
            time?: number;
            begin_shape_index?: number;
          }>;
        }>;
      };
    };

    const firstLeg = json.trip?.legs?.[0];
    if (!firstLeg?.shape) return null;

    const coordinates = decodePolyline6(firstLeg.shape);
    if (coordinates.length < 2) return null;

    const distanceMeters = Math.round((firstLeg.summary?.length ?? 0) * 1000);
    const rawTimeSec = Math.round(firstLeg.summary?.time ?? 0);
    const durationSec =
      leg.mode === 'walk'
        ? Math.max(45, rawTimeSec)
        : Math.max(120, rawTimeSec + 90);

    const steps: StreetManeuver[] = (firstLeg.maneuvers ?? [])
      .slice(0, 18)
      .map((m) => {
        const idx = Math.min(
          coordinates.length - 1,
          Math.max(0, m.begin_shape_index ?? 0)
        );
        return {
          instruction: m.instruction || 'Continue',
          streetName: m.street_names?.[0],
          distanceMeters: Math.round((m.length ?? 0) * 1000),
          durationSec: Math.round(m.time ?? 0),
          coordinate: coordinates[idx],
        };
      });

    return {
      key: canonicalKey,
      status: 'ok',
      provider,
      distanceMeters: distanceMeters > 0 ? distanceMeters : 50,
      durationSec:
        durationSec > 0 ? durationSec : streetDurationSeconds(distanceMeters, leg.mode, true),
      coordinates,
      steps,
    };
  } catch {
    return null;
  }
}

async function queryOrsLeg(
  leg: StreetLegRequest,
  canonicalKey: string,
  env: StreetRoutingEnv,
  fetchFn: typeof fetch
): Promise<StreetLegHydrationResult | null> {
  const orsKey = env.ORS_API_KEY?.trim();
  if (!orsKey) return null;

  const profile = leg.mode === 'walk' ? 'foot-walking' : 'cycling-regular';
  const endpoint = `https://api.openrouteservice.org/v2/directions/${profile}/geojson`;

  try {
    const res = await fetchJsonWithTimeout(
      endpoint,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: orsKey,
          Accept: 'application/geo+json, application/json',
        },
        body: JSON.stringify({
          coordinates: [
            [leg.from.lng, leg.from.lat],
            [leg.to.lng, leg.to.lat],
          ],
          options: { avoid_features: ['ferries'] },
        }),
      },
      PER_LEG_TIMEOUT_MS,
      fetchFn
    );

    if (!res.ok) return null;

    const json = (await res.json()) as {
      features?: Array<{
        geometry?: { coordinates?: Array<[number, number]> };
        properties?: {
          summary?: { distance?: number; duration?: number };
          segments?: Array<{
            steps?: Array<{
              instruction?: string;
              name?: string;
              distance?: number;
              duration?: number;
              way_points?: [number, number];
            }>;
          }>;
        };
      }>;
    };

    const feat = json.features?.[0];
    const coordinates = feat?.geometry?.coordinates;
    if (!coordinates || coordinates.length < 2) return null;

    const distanceMeters = Math.round(feat.properties?.summary?.distance ?? 0);
    const rawDuration = Math.round(feat.properties?.summary?.duration ?? 0);
    const durationSec =
      leg.mode === 'ebike'
        ? streetDurationSeconds(distanceMeters, 'ebike', true)
        : leg.mode === 'bike'
          ? Math.max(120, rawDuration + 90)
          : Math.max(45, rawDuration);

    const steps: StreetManeuver[] = (feat.properties?.segments?.[0]?.steps ?? [])
      .slice(0, 18)
      .map((s) => {
        const idx = Math.min(coordinates.length - 1, Math.max(0, s.way_points?.[0] ?? 0));
        return {
          instruction: s.instruction || 'Continue',
          streetName: s.name && s.name !== '-' ? s.name : undefined,
          distanceMeters: Math.round(s.distance ?? 0),
          durationSec: Math.round(s.duration ?? 0),
          coordinate: coordinates[idx],
        };
      });

    return {
      key: canonicalKey,
      status: 'ok',
      provider: 'ors_heigit',
      distanceMeters,
      durationSec,
      coordinates,
      steps,
    };
  } catch {
    return null;
  }
}

async function resolveSingleStreetLeg(
  leg: StreetLegRequest,
  env: StreetRoutingEnv,
  nowMs: number,
  fetchFn: typeof fetch
): Promise<StreetLegHydrationResult> {
  const canonicalKey = makeStreetLegCacheKey({
    mode: leg.mode,
    from: leg.from,
    to: leg.to,
    fromSnapId: leg.fromSnapId,
    toSnapId: leg.toSnapId,
    avoidStairs: leg.avoidStairs,
  });

  const cached = await readEdgeCache(canonicalKey, nowMs);
  if (cached) {
    return { ...cached, key: leg.key, cached: true };
  }

  const offline = computeOfflineStreetLeg({
    key: leg.key,
    mode: leg.mode,
    from: leg.from,
    to: leg.to,
    avoidStairs: leg.avoidStairs,
    timeMinutes: leg.timeMinutes,
  });

  if (offline.status === 'no_path') {
    await writeEdgeCache(canonicalKey, offline, nowMs);
    return offline;
  }

  const valhalla = await queryValhallaLeg(leg, leg.key, env, fetchFn);
  if (valhalla) {
    await writeEdgeCache(canonicalKey, valhalla, nowMs);
    return valhalla;
  }

  const ors = await queryOrsLeg(leg, leg.key, env, fetchFn);
  if (ors) {
    await writeEdgeCache(canonicalKey, ors, nowMs);
    return ors;
  }

  await writeEdgeCache(canonicalKey, offline, nowMs);
  return offline;
}

export async function handleStreetRouteBatch(
  legs: StreetLegRequest[],
  env: StreetRoutingEnv,
  fetchFn: typeof fetch = fetch
): Promise<StreetRouteBatchResponse> {
  const nowMs = Date.now();
  const resolved = await Promise.all(
    legs.map((leg) => resolveSingleStreetLeg(leg, env, nowMs, fetchFn))
  );
  const results: Record<string, StreetLegHydrationResult> = {};
  let provider: StreetProvider = 'fallback_grid';
  let anyFallback = false;
  let anyReal = false;
  for (const item of resolved) {
    results[item.key] = item;
    if (item.provider !== 'fallback_grid') {
      provider = item.provider;
      anyReal = true;
    } else {
      anyFallback = true;
    }
  }
  return {
    results,
    provider,
    partial: anyReal && anyFallback,
  };
}
