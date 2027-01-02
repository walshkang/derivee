import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import worker from '../src/index.ts';
import { ALERTS_CACHE_KEY_URL, parseMtaAlertsJson } from '../src/alerts.ts';

describe('Worker GET /api/live/alerts (Zero KV, caches.default + stale-while-revalidate)', () => {
  let mf: Miniflare;
  let originalFetch: typeof fetch;

  before(async () => {
    originalFetch = global.fetch;
    mf = new Miniflare(
      convertV4MiniflareOptions({
        modules: true,
        script: 'export default { fetch() { return new Response("miniflare-host"); } }',
      })
    );
    (globalThis as any).caches = await mf.getCaches();
  });

  beforeEach(async () => {
    const cache = (globalThis as any).caches.default as Cache;
    await cache.delete(new Request(ALERTS_CACHE_KEY_URL));
  });

  after(async () => {
    global.fetch = originalFetch;
    delete (globalThis as any).caches;
    await mf.dispose();
  });

  function makeSampleAlertsPayload(nowSec: number) {
    return {
      entity: [
        {
          id: 'alert-1',
          alert: {
            active_period: [{ start: nowSec - 600, end: nowSec + 3600 }],
            informed_entity: [
              { agency_id: 'MTASBWY', route_id: 'L' },
              { agency_id: 'MTASBWY', route_id: 'G' },
            ],
            header_text: {
              translation: [{ language: 'en', text: '<b>L</b> &amp; G trains suspended at Lorimer St' }],
            },
            description_text: {
              translation: [{ language: 'en', text: 'Emergency track work.&nbsp;Use buses.' }],
            },
            'transit_realtime.mercury_alert': { alert_type: 'Part Suspended' },
          },
        },
        {
          // Duplicate header/routes should be deduped
          id: 'alert-1-dup',
          alert: {
            active_period: [{ start: nowSec - 300, end: nowSec + 3600 }],
            informed_entity: [
              { agency_id: 'MTASBWY', route_id: 'G' },
              { agency_id: 'MTASBWY', route_id: 'L' },
            ],
            header_text: {
              translation: [{ language: 'en', text: 'L & G trains suspended at Lorimer St' }],
            },
          },
        },
        {
          // Expired alert must be dropped
          id: 'alert-expired',
          alert: {
            active_period: [{ start: nowSec - 7200, end: nowSec - 60 }],
            informed_entity: [{ agency_id: 'MTASBWY', route_id: '7' }],
            header_text: { translation: [{ language: 'en', text: 'Old delay' }] },
          },
        },
      ],
    };
  }

  it('miss -> fetches upstream, normalizes alerts, stores in caches.default, and hit avoids refetch (zero KV)', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    let fetchCount = 0;
    global.fetch = async (input) => {
      fetchCount++;
      assert.match(String(input), /camsys%2Fall-alerts\.json/);
      return new Response(JSON.stringify(makeSampleAlertsPayload(nowSec)), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const env = {} as any; // ZERO KV bindings
    const res1 = await worker.fetch(
      new Request('https://derivee-api.walsh-8de.workers.dev/api/live/alerts'),
      env
    );
    assert.equal(res1.status, 200);
    assert.equal(res1.headers.get('Cache-Control'), 'public, max-age=60, stale-while-revalidate=120');
    const json1 = (await res1.json()) as any;
    assert.equal(fetchCount, 1);
    assert.equal(json1.source, 'live-mta-alerts');
    assert.equal(json1.alerts.length, 1);
    assert.deepEqual(json1.alerts[0].routeIds, ['G', 'L']);
    assert.equal(json1.alerts[0].severity, 'severe');
    assert.equal(json1.alerts[0].effect, 'part_suspended');
    assert.equal(json1.alerts[0].header, 'L & G trains suspended at Lorimer St');
    assert.equal(json1.alerts[0].description, 'Emergency track work. Use buses.');

    // Cache hit -> zero additional upstream fetches
    const res2 = await worker.fetch(
      new Request('https://derivee-api.walsh-8de.workers.dev/api/live/alerts'),
      env
    );
    assert.equal(res2.status, 200);
    const json2 = (await res2.json()) as any;
    assert.equal(fetchCount, 1);
    assert.equal(json2.source, 'live-mta-alerts');
    assert.equal(json2.alerts.length, 1);
  });

  it('falls back to subway-alerts.json if all-alerts returns HTTP 500', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const seen: string[] = [];
    global.fetch = async (input) => {
      const url = String(input);
      seen.push(url);
      if (url.includes('all-alerts')) {
        return new Response('Upstream error', { status: 500 });
      }
      return new Response(JSON.stringify(makeSampleAlertsPayload(nowSec)), { status: 200 });
    };

    const res = await worker.fetch(
      new Request('https://derivee-api.walsh-8de.workers.dev/api/live/alerts'),
      {} as any
    );
    assert.equal(res.status, 200);
    const json = (await res.json()) as any;
    assert.equal(seen.length, 2);
    assert.match(seen[1], /subway-alerts/);
    assert.equal(json.source, 'live-mta-alerts');
    assert.equal(json.alerts.length, 1);
  });

  it('returns offline-fallback on HTTP 500 without caching failure', async () => {
    let fetchCount = 0;
    global.fetch = async () => {
      fetchCount++;
      return new Response('Internal Server Error', { status: 500 });
    };

    const res1 = await worker.fetch(
      new Request('https://derivee-api.walsh-8de.workers.dev/api/live/alerts'),
      {} as any
    );
    assert.equal(res1.status, 200);
    const json1 = (await res1.json()) as any;
    assert.equal(json1.source, 'offline-fallback');
    assert.deepEqual(json1.alerts, []);

    // Failure was NOT cached — next request retries upstream
    const callsAfterFirst = fetchCount;
    await worker.fetch(
      new Request('https://derivee-api.walsh-8de.workers.dev/api/live/alerts'),
      {} as any
    );
    assert.ok(fetchCount > callsAfterFirst);
  });

  it('handles malformed JSON cleanly without crashing worker', async () => {
    global.fetch = async () => new Response('{not-valid-json', { status: 200 });

    const res = await worker.fetch(
      new Request('https://derivee-api.walsh-8de.workers.dev/api/live/alerts'),
      {} as any
    );
    assert.equal(res.status, 200);
    const json = (await res.json()) as any;
    assert.equal(json.source, 'offline-fallback');
    assert.deepEqual(json.alerts, []);
    assert.deepEqual(parseMtaAlertsJson('bad-input'), []);
  });

  it('keeps /api/live/mta deferred (returns 404)', async () => {
    const res = await worker.fetch(
      new Request('https://derivee-api.walsh-8de.workers.dev/api/live/mta'),
      {} as any
    );
    assert.equal(res.status, 404);
  });
});
