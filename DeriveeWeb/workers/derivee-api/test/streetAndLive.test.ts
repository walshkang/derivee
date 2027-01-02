import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.ts';
import {
  decodePolyline6,
  getConfiguredStreetProvider,
  handleStreetRouteBatch,
} from '../src/street.ts';
import {
  formatNominatimCategory,
  GEOCODE_USER_AGENT,
  getLiveCitiBikeDocks,
  getLiveMtaEquipmentOutages,
  searchNycPlacesGeocode,
} from '../src/live.ts';

function encodePolyline6(points: Array<[number, number]>): string {
  // Helper accepting [lng, lat] points
  let lastLat = 0;
  let lastLng = 0;
  let out = '';
  const encodeSigned = (val: number) => {
    let v = val < 0 ? ~(val << 1) : val << 1;
    while (v >= 0x20) {
      out += String.fromCharCode((0x20 | (v & 0x1f)) + 63);
      v >>= 5;
    }
    out += String.fromCharCode(v + 63);
  };
  for (const [lng, lat] of points) {
    const iLat = Math.round(lat * 1e6);
    const iLng = Math.round(lng * 1e6);
    encodeSigned(iLat - lastLat);
    encodeSigned(iLng - lastLng);
    lastLat = iLat;
    lastLng = iLng;
  }
  return out;
}

describe('CF Worker Street, Citi Bike & Geocode Endpoints (Wave M-S2)', () => {
  it('supports OPTIONS POST preflight and keyless /api/route/street fallback_grid + tunnel block', async () => {
    const optReq = new Request('https://derivee-api.walsh-8de.workers.dev/api/route/street', {
      method: 'OPTIONS',
      headers: { Origin: 'http://localhost:5173' },
    });
    const env = { PACK: {} as any };
    const optRes = await worker.fetch(optReq, env);
    assert.equal(optRes.status, 204);
    assert.match(optRes.headers.get('Access-Control-Allow-Methods') ?? '', /POST/);

    const badReq = new Request('https://derivee-api.walsh-8de.workers.dev/api/route/street', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        legs: [
          {
            key: 'bad',
            mode: 'walk',
            from: { lat: 37.77, lng: -122.4 },
            to: { lat: 40.75, lng: -73.98 },
          },
        ],
      }),
    });
    const badRes = await worker.fetch(badReq, env);
    assert.equal(badRes.status, 400);

    const postReq = new Request('https://derivee-api.walsh-8de.workers.dev/api/route/street', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        legs: [
          {
            key: 'walk:midtown',
            mode: 'walk',
            from: { lat: 40.7559, lng: -73.9871 },
            to: { lat: 40.7527, lng: -73.9772 },
          },
          {
            key: 'walk:hudson',
            mode: 'walk',
            from: { lat: 40.735, lng: -74.0292 },
            to: { lat: 40.7506, lng: -73.9935 },
          },
        ],
      }),
    });
    const postRes = await worker.fetch(postReq, env);
    assert.equal(postRes.status, 200);
    const json = (await postRes.json()) as any;
    assert.equal(json.provider, 'fallback_grid');
    assert.equal(json.results['walk:midtown'].status, 'fallback');
    assert.ok(json.results['walk:midtown'].coordinates.length >= 2);
    assert.equal(json.results['walk:hudson'].status, 'no_path');
  });

  it('decodes polyline6 and routes Stage 1/2 Valhalla when STADIA_API_KEY or VALHALLA_BASE_URL is configured', async () => {
    assert.equal(getConfiguredStreetProvider({}), 'fallback_grid');
    assert.equal(getConfiguredStreetProvider({ STADIA_API_KEY: 'k' }), 'stadia_valhalla');
    assert.equal(
      getConfiguredStreetProvider({ STADIA_API_KEY: 'k', VALHALLA_BASE_URL: 'https://v.example' }),
      'self_hosted_valhalla'
    );

    const shape = encodePolyline6([
      [-73.9871, 40.7559],
      [-73.982, 40.754],
      [-73.9772, 40.7527],
    ]);
    assert.equal(decodePolyline6(shape).length, 3);

    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          trip: {
            legs: [
              {
                shape,
                summary: { length: 1.25, time: 300 },
                maneuvers: [
                  {
                    instruction: 'Bike East on 42nd St',
                    street_names: ['E 42 St'],
                    length: 1.25,
                    time: 300,
                    begin_shape_index: 0,
                  },
                ],
              },
            ],
          },
        }),
        { status: 200 }
      );

    const res = await handleStreetRouteBatch(
      [
        {
          key: 'ebike:42st',
          mode: 'ebike',
          from: { lat: 40.7559, lng: -73.9871 },
          to: { lat: 40.7527, lng: -73.9772 },
        },
      ],
      { STADIA_API_KEY: 'test-key' },
      mockFetch
    );

    assert.equal(res.provider, 'stadia_valhalla');
    const leg = res.results['ebike:42st'];
    assert.equal(leg.status, 'ok');
    assert.equal(leg.distanceMeters, 1250);
    // 300s ride + 90s Citi Bike unlock+dock overhead
    assert.equal(leg.durationSec, 390);
    assert.equal(leg.steps[0].instruction, 'Bike East on 42nd St');
  });

  it('merges live GBFS Citi Bike station info + status and filters closed docks', async () => {
    const mockFetch: typeof fetch = async (url) => {
      const s = String(url);
      if (s.includes('station_information')) {
        return new Response(
          JSON.stringify({
            data: {
              stations: [
                { station_id: '100', name: 'Bedford & N 7', lat: 40.717, lon: -73.957, capacity: 35 },
                { station_id: '101', name: 'Offline Dock', lat: 40.72, lon: -73.95, capacity: 20 },
                { station_id: '102', name: 'Out of Area', lat: 39.9, lon: -75.1, capacity: 20 },
              ],
            },
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          data: {
            stations: [
              {
                station_id: '100',
                num_bikes_available: 10,
                num_ebikes_available: 3,
                num_docks_available: 12,
                is_installed: 1,
                is_renting: 1,
                is_returning: 1,
              },
              {
                station_id: '101',
                num_bikes_available: 0,
                num_ebikes_available: 0,
                num_docks_available: 0,
                is_installed: 1,
                is_renting: 0,
                is_returning: 0,
              },
              {
                station_id: '102',
                num_bikes_available: 4,
                num_ebikes_available: 1,
                num_docks_available: 5,
                is_installed: 1,
                is_renting: 1,
                is_returning: 1,
              },
            ],
          },
        }),
        { status: 200 }
      );
    };

    const feed = await getLiveCitiBikeDocks(mockFetch, { bypassCache: true });
    assert.equal(feed.source, 'live-gbfs');
    assert.equal(feed.docks.length, 1);
    assert.equal(feed.docks[0].id, 'gbfs-100');
    assert.equal(feed.docks[0].bikesAvailable, 7);
    assert.equal(feed.docks[0].ebikesAvailable, 3);
    assert.equal(feed.docks[0].docksAvailable, 12);
  });

  it('validates and transforms NYC geocoding queries with addressdetails=1 and 300s edge caching', async () => {
    const shortRes = await searchNycPlacesGeocode('a');
    assert.ok(shortRes.error);
    assert.equal(shortRes.results.length, 0);

    assert.equal(formatNominatimCategory('coffee_shop'), 'Coffee Shop');
    assert.equal(formatNominatimCategory('house'), null);
    assert.equal(formatNominatimCategory('building'), null);
    assert.equal(formatNominatimCategory('yes'), null);
    assert.equal(formatNominatimCategory(undefined), null);

    let fetchCount = 0;
    let seenUrl = '';
    let seenUserAgent = '';
    const mockFetch: typeof fetch = async (input, init) => {
      fetchCount++;
      seenUrl = String(input);
      seenUserAgent = String((init?.headers as Record<string, string>)?.['User-Agent'] ?? '');
      return new Response(
        JSON.stringify([
          {
            place_id: 999,
            name: 'Tip-Top',
            type: 'bar',
            category: 'amenity',
            display_name: 'Tip-Top, 432 Franklin Ave, Bedford-Stuyvesant, Brooklyn, New York',
            lat: '40.6849',
            lon: '-73.9557',
            address: {
              house_number: '432',
              road: 'Franklin Ave',
              neighbourhood: 'Bedford-Stuyvesant',
              borough: 'Brooklyn',
            },
          },
          {
            place_id: 1000,
            name: 'Residential Spot',
            type: 'house',
            category: 'building',
            display_name: '100 Main St, Williamsburg, Kings County, New York',
            lat: '40.715',
            lon: '-73.96',
            address: {
              house_number: '100',
              road: 'Main St',
              suburb: 'Williamsburg',
            },
          },
          {
            place_id: 1001,
            name: 'McCarren Park',
            display_name: 'McCarren Park, Williamsburg, Kings County, New York',
            lat: '40.7205',
            lon: '-73.9515',
          },
        ]),
        { status: 200 }
      );
    };

    const store = new Map<string, Response>();
    const mockCache = {
      async match(req: RequestInfo | URL) {
        const key = typeof req === 'string' ? req : req instanceof URL ? req.href : req.url;
        return store.get(key)?.clone();
      },
      async put(req: RequestInfo | URL, res: Response) {
        const key = typeof req === 'string' ? req : req instanceof URL ? req.href : req.url;
        store.set(key, res.clone());
      },
    } as unknown as Cache;

    const geoRes = await searchNycPlacesGeocode('Tip-Top', mockFetch, { cache: mockCache });
    assert.equal(fetchCount, 1);
    assert.match(seenUrl, /addressdetails=1/);
    assert.equal(seenUserAgent, GEOCODE_USER_AGENT);
    assert.equal(geoRes.error, undefined);
    assert.equal(geoRes.results.length, 3);
    assert.equal(geoRes.results[0].name, 'Tip-Top');
    assert.equal(geoRes.results[0].subtitle, 'Bar · 432 Franklin Ave');
    assert.equal(geoRes.results[0].borough, 'Brooklyn');
    assert.equal(geoRes.results[0].source, 'geocode');
    assert.equal(geoRes.results[1].subtitle, '100 Main St · Williamsburg');
    assert.equal(geoRes.results[1].borough, 'Williamsburg');
    assert.equal(geoRes.results[2].subtitle, 'Williamsburg, Kings County');

    // Verify 300s Cache-Control header stored in edge cache
    const cachedEntry = Array.from(store.values())[0];
    assert.equal(cachedEntry?.headers.get('Cache-Control'), 'public, max-age=300');

    // Second normalized query hits edge cache without upstream fetch
    const hitRes = await searchNycPlacesGeocode('  tip-top  ', mockFetch, { cache: mockCache });
    assert.equal(fetchCount, 1);
    assert.equal(hitRes.results.length, 3);
  });

  it('serves GET /api/delta from R2 pwa-reliability-{city}.json and degrades cleanly when absent', async () => {
    const sampleDelta = {
      city: 'nyc',
      generated_at: 1700000000,
      window_days: 30,
      routes: {
        L: {
          on_time_pct: 91.5,
          median_delay_sec: 15,
          p90_delay_sec: 85,
          ewt_seconds: 12.2,
          sample_count: 1400,
        },
      },
    };
    const envWithR2 = {
      PACK: {
        async get(key: string) {
          if (key === 'pwa-reliability-nyc.json') {
            return {
              body: JSON.stringify(sampleDelta),
              httpEtag: '"delta-v1"',
            };
          }
          return null;
        },
      } as any,
    };

    const hitRes = await worker.fetch(
      new Request('https://derivee-api.walsh-8de.workers.dev/api/delta?city=nyc'),
      envWithR2
    );
    assert.equal(hitRes.status, 200);
    assert.equal(hitRes.headers.get('ETag'), '"delta-v1"');
    const hitJson = (await hitRes.json()) as any;
    assert.equal(hitJson.routes.L.on_time_pct, 91.5);

    const missRes = await worker.fetch(
      new Request('https://derivee-api.walsh-8de.workers.dev/api/delta?city=bos'),
      envWithR2
    );
    assert.equal(missRes.status, 200);
    const missJson = (await missRes.json()) as any;
    assert.deepEqual(missJson.routes, {});
  });

  it('fetches and normalizes live MTA ENE outages while filtering inactive equipment', async () => {
    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify([
          {
            equipment: 'EL404',
            station: 'Times Sq-42 St',
            borough: 'MN',
            equipmenttype: 'EL',
            serving: 'Street to mezzanine',
            reason: 'Repair',
            estimatedreturntoservice: '11/30/2026',
            isactive: 'Y',
          },
          {
            equipment: 'EL405',
            station: 'Union Sq',
            borough: 'MN',
            equipmenttype: 'EL',
            serving: 'Mezzanine to platform',
            reason: 'Fixed',
            isactive: 'N',
          },
        ]),
        { status: 200 }
      );

    const feed = await getLiveMtaEquipmentOutages(mockFetch, { bypassCache: true });
    assert.equal(feed.source, 'live-mta-ene');
    assert.equal(feed.outages.length, 1);
    assert.equal(feed.outages[0].equipmentId, 'EL404');
    assert.equal(feed.outages[0].normalizedStation, 'times sq 42 st');
  });
});
