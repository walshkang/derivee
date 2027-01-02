#!/usr/bin/env node
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WEB_DIR = path.resolve(__dirname, '..');
const PORT = 5181;
const BASE_URL = `http://localhost:${PORT}`;

const CHROME_PATH =
  process.env.CHROME_PATH ||
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

async function waitForServer(url, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/api/health`);
      if (res.ok) return;
    } catch {
      // Wait and retry
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Vite server did not become healthy at ${url} within ${timeoutMs}ms`);
}

async function run() {
  const viteProc = spawn(
    path.join(WEB_DIR, 'node_modules/.bin/vite'),
    ['--port', String(PORT), '--strictPort'],
    {
      cwd: WEB_DIR,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env },
    }
  );

  let viteLogs = '';
  viteProc.stdout.on('data', (d) => {
    viteLogs += d.toString();
  });
  viteProc.stderr.on('data', (d) => {
    viteLogs += d.toString();
  });

  const browser = await chromium.launch({
    executablePath: CHROME_PATH,
    headless: true,
    args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-webgl'],
  });

  try {
    await waitForServer(BASE_URL);
    console.log('[E2E] Vite server ready at', BASE_URL);

    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      geolocation: { latitude: 40.7559, longitude: -73.9871 },
      permissions: ['geolocation'],
    });

    // Mock external-network live feeds (Citi Bike, ENE Outages, Geocode);
    // let /api/route/street and /api/delta execute against the real Vite server!
    let streetRequestsCount = 0;
    let lastStreetRequestBody = null;

    await context.route('**/api/live/citibike', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          source: 'live-gbfs',
          updatedAt: Date.now(),
          docks: [
            {
              id: 'gbfs-tsq',
              name: 'Broadway & W 41 St',
              lat: 40.7552,
              lng: -73.9866,
              capacity: 40,
              bikesAvailable: 8,
              ebikesAvailable: 4,
              docksAvailable: 14,
              isRenting: true,
              isReturning: true,
            },
            {
              id: 'gbfs-union',
              name: 'E 14 St & Broadway',
              lat: 40.7346,
              lng: -73.9901,
              capacity: 35,
              bikesAvailable: 5,
              ebikesAvailable: 3,
              docksAvailable: 11,
              isRenting: true,
              isReturning: true,
            },
          ],
        }),
      });
    });

    await context.route('**/api/live/ene', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          source: 'live-mta-ene',
          updatedAt: Date.now(),
          outages: [
            {
              equipmentId: 'EL234',
              stationName: 'Times Sq-42 St',
              normalizedStation: 'times sq 42 st',
              borough: 'MN',
              equipmentType: 'EL',
              serving: 'Street to 1/2/3/N/Q mezzanine',
              reason: 'Maintenance',
              estimatedReturn: '12/01/2026',
              matchedStopIds: [],
            },
          ],
        }),
      });
    });

    await context.route('**/api/places/geocode*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          results: [
            {
              id: 'geo-union',
              name: 'Union Square Park',
              subtitle: 'Manhattan, NY',
              borough: 'Manhattan',
              lat: 40.7359,
              lng: -73.9906,
              source: 'geocode',
            },
          ],
        }),
      });
    });

    await context.route('**/api/route/street', async (route) => {
      streetRequestsCount++;
      lastStreetRequestBody = route.request().postDataJSON();
      await route.continue();
    });

    // Bridge ONLY the binary WASM routing.worker in browser runtime so TripPlanner UI,
    // coordinate snapping, MapLibre GeoJSON overlays, hydration, and LegDetailView run natively.
    await context.addInitScript(() => {
      const OrigWorker = window.Worker;
      window.Worker = class PatchedWorker {
        constructor(url, opts) {
          const urlStr = String(url);
          if (!urlStr.includes('routing.worker')) {
            return new OrigWorker(url, opts);
          }
          this.listeners = new Set();
          this.onmessage = null;
          this.onerror = null;
          this._stops = null;
        }
        addEventListener(type, fn) {
          if (type === 'message') this.listeners.add(fn);
        }
        removeEventListener(type, fn) {
          if (type === 'message') this.listeners.delete(fn);
        }
        terminate() {}
        _emit(data) {
          const evt = { data };
          this.onmessage?.(evt);
          this.listeners.forEach((fn) => fn(evt));
        }
        async _ensureStops() {
          if (!this._stops) {
            const res = await fetch('/data/stops.json');
            this._stops = await res.json();
          }
          return this._stops;
        }
        async postMessage(msg) {
          if (msg.type === 'INIT') {
            await this._ensureStops();
            this._emit({
              type: 'READY',
              loadTimeMs: 4,
              patterns: [{ route_id: 'Q', direction_id: 0, headsign: 'Coney Island' }],
            });
            return;
          }
          if (msg.type === 'FIND_STOPS') {
            const stops = await this._ensureStops();
            const allowBus = ((msg.flags || 0) & 8) !== 0;
            const scored = stops
              .filter((s) => (allowBus ? true : s.t !== 'b'))
              .map((s) => {
                const dLat = (s.lat - msg.lat) * 111320;
                const dLon = (s.lon - msg.lon) * 84000;
                return { s, dist: Math.hypot(dLat, dLon) };
              })
              .sort((a, b) => a.dist - b.dist)
              .slice(0, msg.maxResults || 3)
              .map(({ s, dist }) => ({
                stop_id: s.id,
                distance_meters: Math.round(dist),
                walk_duration_sec: Math.max(45, Math.round(dist / 1.3)),
                latitude: s.lat,
                longitude: s.lon,
                flags: msg.flags || 0,
                shade_percentage: 0.2,
                pet_index_celsius: 21,
              }));
            this._emit({ type: 'STOPS_RESULT', stops: scored, queryId: msg.queryId });
            return;
          }
          if (msg.type === 'ROUTE') {
            const dep = msg.departure_timestamp + 180;
            this._emit({
              type: 'RESULT',
              profile: msg.profile || 'fastest',
              flags: msg.flags || 0,
              queryId: msg.queryId,
              segments: [
                {
                  board_stop_id: msg.origin_stop_id,
                  exit_stop_id: msg.dest_stop_id,
                  trip_id: 1,
                  departure_time: dep,
                  arrival_time: dep + 720,
                  route_id: 0,
                  transfer_distance_m: 0,
                  is_transfer: false,
                },
              ],
            });
          }
        }
      };
    });

    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto(BASE_URL, { waitUntil: 'domcontentloaded' });

    // Verify Basemap + pre-install TransitOverlays mount subway ribbons & station bullets before OPFS install
    await page.waitForFunction(
      () =>
        Boolean(
          window.__mapInstance &&
            window.__mapInstance.getLayer('transit-lines-layer') &&
            window.__mapInstance.getLayer('transit-stations-layer')
        ),
      null,
      { timeout: 20_000 }
    );
    console.log('[E2E] Verified basemap + pre-install subway lines & station overlays rendered');

    // Seed OPFS nyc pack directory so App renders TripPlanner on reload
    await page.evaluate(async () => {
      const root = await navigator.storage.getDirectory();
      const nyc = await root.getDirectoryHandle('nyc', { create: true });
      const files = {
        'city_config.json': JSON.stringify({ version: 4, displayName: 'New York City' }),
        'transit.sqlite': 'SQLite format 3\0stub',
        'transit-lines.geojson': JSON.stringify({ type: 'FeatureCollection', features: [] }),
        'ultra_transfers.csr': 'ULTR0001',
        'timetable.bin': 'DRV1',
        'walk_graph.bin': 'WALK0001',
      };
      for (const [name, content] of Object.entries(files)) {
        const fh = await nyc.getFileHandle(name, { create: true });
        const w = await fh.createWritable();
        await w.write(new TextEncoder().encode(content));
        await w.close();
      }
      localStorage.setItem(
        'derivee_pack_nyc',
        JSON.stringify({
          isInstalled: true,
          slug: 'nyc',
          version: 4,
          displayName: 'New York City',
          seasonLabel: 'Summer 2026',
          installedAt: new Date().toISOString(),
          totalBytes: 128,
          files: [],
        })
      );
      localStorage.setItem('derivee_pack_dismissed', 'true');
    });

    await page.reload({ waitUntil: 'networkidle' });

    // Expand bottom sheet if needed & wait for TripPlanner Offline Ready status
    const sheetDragArea = page.locator('.bottom-sheet, [data-sheet-detent]').first();
    if (await sheetDragArea.count()) {
      await sheetDragArea.evaluate(() => {});
    }

    await page.waitForSelector('#origin-stop-input', { timeout: 10_000 });
    await page.waitForSelector('.engine-status-ready', { timeout: 10_000 });
    console.log('[E2E] TripPlanner mounted and engine ready');

    // 1. Tap "My Location" button for Origin and await async getCurrentPosition resolution
    await page.getByRole('button', { name: /My Location/i }).click();
    await page.waitForFunction(
      () => (document.querySelector('#origin-stop-input'))?.value === 'My Location',
      null,
      { timeout: 5_000 }
    );
    const originVal = await page.locator('#origin-stop-input').inputValue();
    assert.equal(originVal, 'My Location');

    // 2. Type "Union" in Destination and pick mocked geocoded "Union Square Park" or Station
    await page.locator('#dest-stop-input').click();
    await page.locator('#dest-stop-input').fill('Union Sq');
    await page.waitForSelector('.stop-autocomplete-dropdown .stop-suggestion-item', { timeout: 5_000 });
    const geocodeOption = page.locator('.stop-suggestion-item', { hasText: 'Union Square Park' });
    if ((await geocodeOption.count()) > 0) {
      await geocodeOption.first().click();
    } else {
      await page.locator('.stop-suggestion-item').first().click();
    }

    // 3. Toggle Avoid Stairs ON
    const stepFreeBtn = page.getByRole('button', { name: /Avoid Stairs/i });
    await stepFreeBtn.click();
    assert.equal(await stepFreeBtn.getAttribute('aria-pressed'), 'true');

    // 4. Execute Find Routes and wait for Phase 2 /api/route/street hydration
    const streetPostPromise = page.waitForResponse(
      (res) => res.url().includes('/api/route/street') && res.status() === 200,
      { timeout: 10_000 }
    );
    await page.getByRole('button', { name: /Find Routes/i }).click();
    await page.waitForSelector('.itinerary-ranked-card', { timeout: 10_000 });
    await streetPostPromise;

    const cardTexts = await page.locator('.itinerary-ranked-card').allInnerTexts();
    console.log(`[E2E] Rendered ${cardTexts.length} itinerary card(s)`);
    assert.ok(cardTexts.length >= 2, 'Expected transit + Citi Bike / walk cards');
    assert.ok(
      cardTexts.some((t) => t.includes('Citi Bike') || t.includes('E-Bike')),
      'Expected Citi Bike card from live GBFS mock'
    );
    assert.ok(
      cardTexts.some((t) => t.includes('Elevator outage') || t.includes('Times Sq')),
      'Expected live MTA elevator outage warning banner on itinerary card'
    );

    // 5. Verify live Vite POST /api/route/street executed with avoidStairs: true
    assert.ok(streetRequestsCount >= 1, 'Expected Phase 2 POST /api/route/street call');
    assert.equal(
      lastStreetRequestBody?.legs?.[0]?.avoidStairs,
      true,
      'Expected avoidStairs: true forwarded in batched /api/route/street request'
    );
    console.log('[E2E] Verified POST /api/route/street with avoidStairs=true');

    // 5.5 Verify boarding coach headline + car zone pill render and inspect transit leg detail
    const coachHeadlineCount = await page.locator('.boarding-coach-headline').count();
    assert.ok(coachHeadlineCount >= 1, 'Expected boarding coach headline on transit itinerary card');
    await page.locator('.itinerary-leg-card.itinerary-leg-card-tappable').first().click();
    await page.waitForSelector('.leg-detail-container .boarding-coach-headline', { timeout: 5_000 });
    await page.getByRole('button', { name: /Back to routes/i }).click();
    console.log('[E2E] Verified car boarding coach card + LegDetailView drill-in');

    // 6. Click a street row to open LegDetailView and toggle Turn-by-Turn Steps accordion
    const streetRow = page.locator('.itinerary-walk-access.itinerary-leg-card-tappable').first();
    await streetRow.click();
    await page.waitForSelector('.street-steps-toggle', { timeout: 5_000 });
    const stepsBtn = page.locator('.street-steps-toggle');
    assert.equal(await stepsBtn.getAttribute('aria-expanded'), 'false');
    await stepsBtn.click();
    assert.equal(await stepsBtn.getAttribute('aria-expanded'), 'true');
    const stepCount = await page.locator('.street-steps-list .street-step-row').count();
    assert.ok(stepCount >= 1, 'Expected Turn-by-Turn Steps rows when expanded');
    console.log(`[E2E] Expanded Turn-by-Turn Steps accordion (${stepCount} step rows)`);
    await page.getByRole('button', { name: /Back to routes/i }).click();

    // 7. Save Place Favorite chip & Live Go Mode step navigation
    const saveBtn = page.locator('.dest-save-btn');
    if ((await saveBtn.count()) > 0) {
      await saveBtn.click();
      await page.waitForSelector('.favorites-bar .favorite-chip', { timeout: 3_000 });
      console.log('[E2E] Saved favorite chip rendered cleanly');
    }

    const goBtn = page.locator('[data-testid="route-go-btn"]').first();
    await goBtn.click();
    await page.waitForSelector('[data-testid="live-go-view"]', { timeout: 5_000 });
    if (process.env.QA_SCREENSHOT_DIR) {
      await page.screenshot({ path: path.join(process.env.QA_SCREENSHOT_DIR, 'e2e_mobile_live_go.png') });
    }
    const eyebrowText = await page.locator('.live-go-eyebrow').textContent();
    assert.match(eyebrowText ?? '', /LEG\s+\d+\/\d+/, `Expected unified LEG X/Y counter, got: ${eyebrowText}`);
    await page.getByRole('button', { name: /Next Step/i }).click();
    await page.getByRole('button', { name: /End live trip/i }).click();
    await page.waitForSelector('.itinerary-ranked-card', { timeout: 5_000 });
    console.log('[E2E] Verified Live Go Mode launch (LEG X/Y) -> Next Step -> End Trip');

    // 8. Verify BottomSheet Maximize & Minimize controls on Mobile + Desktop Floating Sidebar
    const maxBtn = page.locator('[data-testid="sheet-maximize-btn"]');
    const minBtn = page.locator('[data-testid="sheet-collapse-btn"]');
    await maxBtn.click();
    await page.waitForFunction(
      () => document.querySelector('.bottom-sheet')?.getAttribute('data-detent') === '90',
      null,
      { timeout: 3_000 }
    );
    await minBtn.click();
    await page.waitForFunction(
      () => document.querySelector('.bottom-sheet')?.getAttribute('data-detent') === '15',
      null,
      { timeout: 3_000 }
    );
    await minBtn.click(); // restore back to 50

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForFunction(
      () => {
        const rect = document.querySelector('.bottom-sheet')?.getBoundingClientRect();
        return Boolean(rect && rect.width >= 380 && rect.width <= 460 && rect.height >= 500);
      },
      null,
      { timeout: 3_000 }
    );
    const sidebarBox = await page.locator('.bottom-sheet').boundingBox();
    assert.ok(sidebarBox && sidebarBox.width >= 380 && sidebarBox.width <= 460, `Expected ~416px desktop sidebar, got ${sidebarBox?.width}`);
    assert.ok(sidebarBox && sidebarBox.height >= 500, `Expected full-height desktop sidebar, got ${sidebarBox?.height}`);
    if (process.env.QA_SCREENSHOT_DIR) {
      await page.screenshot({ path: path.join(process.env.QA_SCREENSHOT_DIR, 'e2e_desktop_directions.png') });
    }

    await maxBtn.click();
    await page.waitForFunction(
      () => (document.querySelector('.bottom-sheet')?.getBoundingClientRect().width ?? 0) >= 550,
      null,
      { timeout: 3_000 }
    );
    const widenedBox = await page.locator('.bottom-sheet').boundingBox();
    assert.ok(widenedBox && widenedBox.width >= 550, `Expected widened maximized desktop panel, got ${widenedBox?.width}`);

    await minBtn.click();
    await page.waitForFunction(
      () => (document.querySelector('.bottom-sheet')?.getBoundingClientRect().height ?? 999) < 160,
      null,
      { timeout: 3_000 }
    );
    const collapsedBox = await page.locator('.bottom-sheet').boundingBox();
    assert.ok(collapsedBox && collapsedBox.height < 160, `Expected compact collapsed desktop bar, got ${collapsedBox?.height}`);
    console.log('[E2E] Verified desktop floating sidebar + maximize/collapse toggles');

    assert.equal(pageErrors.length, 0, `Unexpected page errors: ${pageErrors.join('; ')}`);
    console.log('[E2E] PASSED: All headless Chrome street routing + Citi Bike + ENE outage assertions passed!');
  } finally {
    await browser.close();
    viteProc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
    if (viteProc.exitCode === null) viteProc.kill('SIGKILL');
  }
}

run().catch((err) => {
  console.error('[E2E] FAILED:', err);
  process.exit(1);
});
