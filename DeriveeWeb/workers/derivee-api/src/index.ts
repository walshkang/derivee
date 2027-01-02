import { getLiveArrivalsForStop } from './gtfs.ts';
import {
  getConfiguredStreetProvider,
  handleStreetRouteBatch,
  isValidNycCoord,
  isValidStreetMode,
  type StreetLegRequest,
  type StreetRoutingEnv,
} from './street.ts';
import { getLiveCitiBikeDocks, getLiveMtaEquipmentOutages, searchNycPlacesGeocode } from './live.ts';
import { ALERTS_CACHE_CONTROL, getLiveMtaServiceAlerts } from './alerts.ts';

export interface Env extends StreetRoutingEnv {
  PACK: R2Bucket;
  RATE_LIMITER?: RateLimit;
  ASSETS?: Fetcher;
}

const ALLOWED_ORIGINS = new Set([
  'https://derivee-api.walsh-8de.workers.dev',
  'https://9c770b10.derivee-web.pages.dev',
  'https://derivee.app',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
]);

function isAllowedOrigin(origin: string | null): boolean {
  if (!origin) return false;
  if (ALLOWED_ORIGINS.has(origin)) return true;
  if (/^https:\/\/[a-z0-9-]+\.derivee-web\.pages\.dev$/.test(origin)) return true;
  if (/^https:\/\/[a-z0-9-]+\.walsh-8de\.workers\.dev$/.test(origin)) return true;
  return false;
}

function getPreflightHeaders(origin: string | null): Headers {
  const headers = new Headers({ Vary: 'Origin' });
  if (isAllowedOrigin(origin)) {
    headers.set('Access-Control-Allow-Origin', origin!);
    headers.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    headers.set('Access-Control-Allow-Headers', 'Content-Type, Range');
    headers.set('Access-Control-Allow-Credentials', 'true');
    headers.set('Access-Control-Max-Age', '86400');
  }
  return headers;
}

function getCorsHeaders(origin: string | null): Record<string, string> {
  const headers: Record<string, string> = { Vary: 'Origin' };
  if (isAllowedOrigin(origin)) {
    headers['Access-Control-Allow-Origin'] = origin!;
    headers['Access-Control-Allow-Credentials'] = 'true';
    headers['Access-Control-Expose-Headers'] = 'Content-Length, Content-Disposition, ETag';
  }
  return headers;
}

function jsonResponse(
  body: unknown,
  status: number,
  origin: string | null,
  extraHeaders: Record<string, string> = {}
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...getCorsHeaders(origin),
      ...extraHeaders,
    },
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin');

    // 1. Handle OPTIONS preflight on any /api/* route FIRST (before auth)
    if (request.method === 'OPTIONS') {
      if (url.pathname.startsWith('/api/')) {
        return new Response(null, {
          status: 204,
          headers: getPreflightHeaders(origin),
        });
      }
      return jsonResponse({ error: 'not_found' }, 404, origin);
    }

    // 2. Health check route: GET /api/health (unauthenticated)
    if (url.pathname === '/api/health' && request.method === 'GET') {
      return jsonResponse(
        {
          ok: true,
          streetRoutingProvider: getConfiguredStreetProvider(env),
        },
        200,
        origin
      );
    }

    // 2.2 Street routing hydration batch: POST /api/route/street
    if (url.pathname === '/api/route/street' && request.method === 'POST') {
      let body: { legs?: unknown[] } | undefined;
      try {
        body = (await request.json()) as { legs?: unknown[] };
      } catch {
        return jsonResponse({ error: 'invalid_json', results: {} }, 400, origin);
      }

      if (!body || !Array.isArray(body.legs) || body.legs.length === 0 || body.legs.length > 16) {
        return jsonResponse(
          { error: 'Expected 1 to 16 street legs', results: {} },
          400,
          origin
        );
      }

      const validLegs: StreetLegRequest[] = [];
      for (const item of body.legs) {
        const raw = item as Partial<StreetLegRequest> | null;
        if (
          !raw ||
          typeof raw.key !== 'string' ||
          raw.key.length === 0 ||
          raw.key.length > 180 ||
          !isValidStreetMode(raw.mode) ||
          !raw.from ||
          !raw.to ||
          !isValidNycCoord(raw.from.lat, raw.from.lng) ||
          !isValidNycCoord(raw.to.lat, raw.to.lng)
        ) {
          return jsonResponse(
            { error: 'Invalid street leg payload or out-of-bounds coordinate', results: {} },
            400,
            origin
          );
        }
        validLegs.push({
          key: raw.key,
          mode: raw.mode,
          from: { lat: raw.from.lat, lng: raw.from.lng },
          to: { lat: raw.to.lat, lng: raw.to.lng },
          fromSnapId: typeof raw.fromSnapId === 'string' ? raw.fromSnapId.slice(0, 80) : undefined,
          toSnapId: typeof raw.toSnapId === 'string' ? raw.toSnapId.slice(0, 80) : undefined,
          avoidStairs: Boolean(raw.avoidStairs),
          timeMinutes:
            typeof raw.timeMinutes === 'number' && Number.isFinite(raw.timeMinutes)
              ? raw.timeMinutes
              : undefined,
        });
      }

      const payload = await handleStreetRouteBatch(validLegs, env);
      return jsonResponse(payload, 200, origin, {
        'Cache-Control': 'private, max-age=60',
      });
    }

    // 2.3 Live Citi Bike GBFS docks: GET /api/live/citibike
    if (url.pathname === '/api/live/citibike' && request.method === 'GET') {
      const data = await getLiveCitiBikeDocks();
      return jsonResponse(data, 200, origin, {
        'Cache-Control': 'public, max-age=20, stale-while-revalidate=30',
      });
    }

    // 2.35 Live MTA Elevator & Escalator outages: GET /api/live/ene
    if (url.pathname === '/api/live/ene' && request.method === 'GET') {
      const data = await getLiveMtaEquipmentOutages();
      return jsonResponse(data, 200, origin, {
        'Cache-Control': 'public, max-age=30, stale-while-revalidate=60',
      });
    }

    // 2.36 Live MTA Service Alerts: GET /api/live/alerts (zero KV, caches.default; /api/live/mta deferred)
    if (url.pathname === '/api/live/alerts' && request.method === 'GET') {
      const data = await getLiveMtaServiceAlerts();
      return jsonResponse(data, 200, origin, {
        'Cache-Control': ALERTS_CACHE_CONTROL,
      });
    }

    // 2.4 Bounded NYC geocoder proxy: GET /api/places/geocode?q=...
    if (url.pathname === '/api/places/geocode' && request.method === 'GET') {
      const rawQ = url.searchParams.get('q') || '';
      const result = await searchNycPlacesGeocode(rawQ);
      if (result.error) {
        return jsonResponse(result, 400, origin);
      }
      return jsonResponse(result, 200, origin, {
        'Cache-Control': 'public, max-age=300',
      });
    }

    // 2.45 Hourly Observer reliability summary: GET /api/delta?city=nyc
    if (url.pathname === '/api/delta' && request.method === 'GET') {
      const city = (url.searchParams.get('city') || 'nyc').replace(/[^a-z0-9_-]/gi, '') || 'nyc';
      const deltaKey = `pwa-reliability-${city}.json`;
      const obj = await env.PACK.get(deltaKey);
      if (!obj) {
        return jsonResponse(
          { city, generated_at: 0, window_days: 30, routes: {} },
          200,
          origin,
          { 'Cache-Control': 'public, max-age=120' }
        );
      }
      const headers = new Headers({
        'Content-Type': 'application/json',
        'Cache-Control': 'public, max-age=900, stale-while-revalidate=1800',
        ...getCorsHeaders(origin),
      });
      if (obj.httpEtag) {
        headers.set('ETag', obj.httpEtag);
      }
      return new Response(obj.body, { status: 200, headers });
    }

    // 2.5 Realtime arrivals: GET /api/realtime/arrivals?stop_id=XXX (or ?stop=XXX)
    if (url.pathname === '/api/realtime/arrivals' && request.method === 'GET') {
      const stop = url.searchParams.get('stop_id') || url.searchParams.get('stop');
      if (!stop) {
        return jsonResponse({ error: 'missing_stop' }, 400, origin);
      }
      const routeId = url.searchParams.get('route_id') || url.searchParams.get('route') || undefined;

      try {
        const data = await getLiveArrivalsForStop(stop, { routeId });
        return jsonResponse(data, 200, origin, {
          'Cache-Control': 'public, max-age=15, stale-while-revalidate=30',
        });
      } catch (err: any) {
        console.warn(`[Realtime] Failed to fetch on-demand arrivals for stop ${stop}:`, err?.message || err);
        return jsonResponse({ error: 'feed_unavailable' }, 503, origin);
      }
    }

    // 2.6 Bike-share status: GET /api/bikeshare/status (GBFS station_status proxy)
    if (url.pathname === '/api/bikeshare/status' && request.method === 'GET') {
      try {
        const resp = await fetch('https://gbfs.lyft.com/gbfs/2.3/bkn/en/station_status.json', {
          headers: { 'User-Agent': 'Derivee/1.0' },
        });
        if (!resp.ok) {
          return jsonResponse({ error: 'gbfs_unavailable' }, 503, origin);
        }
        const data = await resp.json();
        // Pass through with short cache (GBFS TTL is 60s)
        return jsonResponse(data, 200, origin, {
          'Cache-Control': 'public, max-age=30, stale-while-revalidate=30',
        });
      } catch (err: any) {
        console.warn('[BikeShare] GBFS fetch failed:', err?.message || err);
        return jsonResponse({ error: 'gbfs_unavailable' }, 503, origin);
      }
    }

    // 2.7 Geocode: GET /api/geocode?q=... (Nominatim proxy)
    // Browser can't reach Nominatim directly (egress proxy blocks Chromium),
    // so the worker proxies it. Also gives us rate limiting + caching.
    if (url.pathname === '/api/geocode' && request.method === 'GET') {
      const q = url.searchParams.get('q');
      if (!q || q.trim().length < 2) {
        return jsonResponse({ error: 'missing_query' }, 400, origin);
      }
      try {
        const nominatimUrl = `https://nominatim.openstreetmap.org/search?${new URLSearchParams({
          q: q.trim(),
          format: 'json',
          limit: '5',
          countrycodes: 'us',
          viewbox: '-74.3,40.9,-73.6,40.5', // NYC metro
          bounded: '1',
        })}`;
        const resp = await fetch(nominatimUrl, {
          headers: { 'User-Agent': 'Derivee/1.0 (transit routing)' },
        });
        if (!resp.ok) {
          return jsonResponse({ error: 'geocode_unavailable' }, 503, origin);
        }
        const data = await resp.json();
        return jsonResponse(data, 200, origin, {
          'Cache-Control': 'public, max-age=3600', // Places don't move
        });
      } catch (err: any) {
        console.warn('[Geocode] Nominatim fetch failed:', err?.message || err);
        return jsonResponse({ error: 'geocode_unavailable' }, 503, origin);
      }
    }

    // 3. Authenticated session check: GET /api/me
    if (url.pathname === '/api/me' && request.method === 'GET') {
      const userEmail =
        request.headers.get('cf-access-authenticated-user-email') ||
        request.headers.get('Cf-Access-Authenticated-User-Email');

      if (!userEmail) {
        return jsonResponse({ error: 'unauthorized' }, 401, origin);
      }

      return jsonResponse({ email: userEmail }, 200, origin);
    }

    // 3.5 Pack info route: GET /api/pack-info
    if (url.pathname === '/api/pack-info' && request.method === 'GET') {
      const city = url.searchParams.get('city') || 'nyc';
      const requestedVersion = url.searchParams.get('v');
      let packKey = requestedVersion ? `city-${city}-v${requestedVersion}.pack.zst` : `city-${city}.pack.zst`;
      let versionKey = requestedVersion ? `city-${city}-v${requestedVersion}.version.json` : `city-${city}.version.json`;

      // Read pack object metadata without downloading pack body
      let packObj = await env.PACK.head(packKey);
      if (!packObj && !requestedVersion && city === 'nyc') {
        packKey = `city-${city}-v8.pack.zst`;
        versionKey = `city-${city}-v8.version.json`;
        packObj = await env.PACK.head(packKey);
      }
      if (!packObj) {
        return jsonResponse({ error: 'not_found' }, 404, origin);
      }

      let version: number | null = null;
      if (packObj.customMetadata && packObj.customMetadata.version) {
        const parsed = parseInt(packObj.customMetadata.version, 10);
        if (!isNaN(parsed)) version = parsed;
      }

      if (version === null) {
        const versionObj = await env.PACK.get(versionKey);
        if (versionObj) {
          try {
            const raw = await versionObj.json() as { version?: unknown };
            if (typeof raw?.version === 'number' && !isNaN(raw.version)) {
              version = raw.version;
            } else if (typeof raw?.version === 'string') {
              const parsed = parseInt(raw.version, 10);
              if (!isNaN(parsed)) version = parsed;
            }
          } catch {
            // ignore malformed version json
          }
        }
      }

      if (version === null) {
        return jsonResponse({ error: 'version_not_found' }, 404, origin);
      }

      return jsonResponse(
        {
          version,
          size: packObj.size,
          updated_at: packObj.uploaded.toISOString(),
        },
        200,
        origin,
        {
          'Cache-Control': 'no-cache',
        }
      );
    }

    // 4. Pack streaming route: GET /api/pack
    if (url.pathname === '/api/pack' && request.method === 'GET') {
      // Identity verification injected by Cloudflare Access edge
      const userEmail =
        request.headers.get('cf-access-authenticated-user-email') ||
        request.headers.get('Cf-Access-Authenticated-User-Email');

      if (!userEmail) {
        return jsonResponse({ error: 'unauthorized' }, 401, origin);
      }

      // Per-identity rate limiting via ratelimits binding
      if (env.RATE_LIMITER) {
        const { success } = await env.RATE_LIMITER.limit({ key: userEmail });
        if (!success) {
          return jsonResponse(
            { error: 'rate_limited' },
            429,
            origin,
            { 'Retry-After': '60' }
          );
        }
      }

      // Optional version pin: ?v=8 serves city-nyc-v8.pack.zst.
      // Without it, serves city-{city}.pack.zst (with nyc fallback to v8 if unversioned absent).
      const city = url.searchParams.get('city') || 'nyc';
      const v = url.searchParams.get('v');
      let key = v ? `city-${city}-v${v}.pack.zst` : `city-${city}.pack.zst`;

      // Fetch pack object from R2
      let obj = await env.PACK.get(key);
      if (!obj && !v && city === 'nyc') {
        key = `city-${city}-v8.pack.zst`;
        obj = await env.PACK.get(key);
      }
      if (!obj) {
        return jsonResponse({ error: 'not_found' }, 404, origin);
      }

      // Stream object body back directly without buffering
      const headers = new Headers({
        'Content-Type': 'application/zstd',
        'Content-Length': obj.size.toString(),
        'Content-Disposition': `attachment; filename="${key}"`,
        'Cache-Control': 'no-store',
        ...getCorsHeaders(origin),
      });

      if (obj.httpEtag) {
        headers.set('ETag', obj.httpEtag);
      }

      return new Response(obj.body, {
        status: 200,
        headers,
      });
    }

    // 5. Cities manifest streaming route: GET /api/cities
    if (url.pathname === '/api/cities' && request.method === 'GET') {
      // Identity verification injected by Cloudflare Access edge
      const userEmail =
        request.headers.get('cf-access-authenticated-user-email') ||
        request.headers.get('Cf-Access-Authenticated-User-Email');

      if (!userEmail) {
        return jsonResponse({ error: 'unauthorized' }, 401, origin);
      }

      // Per-identity rate limiting via ratelimits binding
      if (env.RATE_LIMITER) {
        const { success } = await env.RATE_LIMITER.limit({ key: userEmail });
        if (!success) {
          return jsonResponse(
            { error: 'rate_limited' },
            429,
            origin,
            { 'Retry-After': '60' }
          );
        }
      }

      // Fetch cities manifest object from R2
      const obj = await env.PACK.get('cities.json');
      if (!obj) {
        return jsonResponse({ error: 'not_found' }, 404, origin);
      }

      // Stream object body back directly without buffering
      const headers = new Headers({
        'Content-Type': 'application/json',
        'Content-Length': obj.size.toString(),
        'Content-Disposition': 'inline; filename="cities.json"',
        'Cache-Control': 'no-store',
        ...getCorsHeaders(origin),
      });

      if (obj.httpEtag) {
        headers.set('ETag', obj.httpEtag);
      }

      return new Response(obj.body, {
        status: 200,
        headers,
      });
    }

    // 5. Basemap streaming route: GET /api/basemap
    if (url.pathname === '/api/basemap' && request.method === 'GET') {
      const city = url.searchParams.get('city') || 'nyc';
      const key = `basemap-${city}.pmtiles`;

      const obj = await env.PACK.get(key, {
        range: request.headers,
        onlyIf: request.headers,
      });

      if (!obj) {
        return jsonResponse({ error: 'not_found' }, 404, origin);
      }

      const headers = new Headers({
        'Content-Type': 'application/vnd.pmtiles',
        'Cache-Control': 'public, max-age=86400',
        ...getCorsHeaders(origin),
      });

      if (obj.httpEtag) {
        headers.set('ETag', obj.httpEtag);
      }

      if (!('body' in obj)) {
        return new Response(null, { status: 304, headers });
      }

      if ('range' in obj && obj.range) {
        const r = obj.range as { offset: number; length: number };
        headers.set('Content-Range', `bytes ${r.offset}-${r.offset + r.length - 1}/${obj.size}`);
        headers.set('Content-Length', r.length.toString());
        return new Response(obj.body, {
          status: 206,
          headers,
        });
      }

      headers.set('Content-Length', obj.size.toString());
      headers.set('Content-Disposition', `attachment; filename="${city}-basemap.pmtiles"`);

      return new Response(obj.body, {
        status: 200,
        headers,
      });
    }

    // 6. Any unmatched /api/* route -> 404 JSON
    if (url.pathname.startsWith('/api/')) {
      return jsonResponse({ error: 'not_found' }, 404, origin);
    }

    // 6. Static assets fallback (PWA shell, HTML, JS, CSS, fonts, wasm)
    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    // Fallback if ASSETS binding not present
    return jsonResponse({ error: 'not_found' }, 404, origin);
  },
};
