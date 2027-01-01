# Merge Plan v2: `derivee-transit-Vneon` → `derivee/DeriveeWeb`

**Status:** Gate 0 **COMPLETE** (baseline verified, source frozen locally, zero repo edits pushed)  
**Source (immutable snapshot):** `walshkang/derivee-transit-Vneon` @ `9d03124` (local tag: `merge-base/vneon-2027-01-01`)  
**Target:** `walshkang/derivee` (`DeriveeWeb/` + `DeriveeWeb/workers/derivee-api/`) @ `f76606c` (`main`)  
**Architecture Direction:** **Option A** — keep `DeriveeWeb`'s offline-first WASM / OPFS / PMTiles / multi-city engine and Cloudflare Worker as the authoritative platform; port pure-TS trust logic and targeted UI parity in small, independently revertible PRs.

> [!NOTE]
> Phase 0 (mutating `derivee-transit-Vneon`'s `main`) has been **deleted** per B4/S1. Both `gtfsSubwayData.json` (`184 KB`), `gtfsRegionalData.json` (`105 KB`), `TimeBucketProfile`, and `/api/live/mta` are **excluded/deferred** from this merge per R1/S2.

---

## 1. Gate 0 Baseline Proof (Completed — Addresses B1, B4, R5, MC1–MC4)

| Check | Result | Measured Ground Truth |
| --- | --- | --- |
| **`DeriveeWeb` build** (`npm run build`) | ✅ **Pass** | `gen_stops.py` & `gen_routes.py` safely preserve pre-built `public/data/*.json` when `transit.sqlite` is absent. `tsc` + `vite v6.4.3` clean (`6.68s`). `dist/assets/index-Dijn5rBj.js`: `1,268.62 kB` (`355.95 kB` gzip). |
| **`verify-precache.js`** | ✅ **Pass** | `28` precached shell entries (`3,955.17 KiB` / `3.86 MB`); zero data packs in `sw.js`. |
| **`DeriveeWeb` unit suite** (`npm test`) | ✅ **515 / 515 Pass** | Initial run before build was `514/515` (`maplibreWorkerRegression.test.ts` expects `dist/`). Re-run after build passed `8/8` (`515/515` total). |
| **`workers/derivee-api` suite** (`npm test`) | ✅ **15 / 15 Pass** | Confirms **zero-KV** operation using Cloudflare's `caches.default` Cache API (sub-30ms parse in test). |
| **Worker bindings (`wrangler.toml`, MC4)** | ✅ **Audited** | Bindings: R2 `PACK` (`fog-of-transit`), `RATE_LIMITER` (`10/60s`), `[assets]` (`../../dist`). **Zero KV namespaces and zero Cron Triggers configured.** |
| **RN & `observer/` audit (MC1 / R2)** | ✅ **Audited** | Zero references to `/api/geocode`, `/api/places/geocode`, `/api/delta`, `/api/live/`, or `derivee_favorites_v1` in `src/`, `app/`, or `observer/`. `observer/` Go only mirrors `public/data/{stops,routes}.json` and `pwa-reliability-{city}.json`. *(Worker response edits remain strictly additive regardless.)* |
| **Proxy diff (`street.ts` vs `streetRouteProxy.ts`, MC2)** | ✅ **Audited** | `475` diff lines. `DeriveeWeb`'s `street.ts` already supports `STADIA_API_KEY`, `VALHALLA_BASE_URL`, `ORS_API_KEY`, and edge cache (`readEdgeCache`/`writeEdgeCache`). Only Vneon's river-barrier coordinates (`streetRouting.ts`) need 3-way review. |
| **Remote branches & LOC split (MC3)** | ✅ **Audited** | `wave/street-routing` points to `f76606c` (same as `main`). Other branches (`archive/old-main`, `feature/brownfield-sleepy-hermes`, `wave/w2-*`, `wave/w7-*`, `wave/receipt-tooling`) are separate prior waves. `DeriveeWeb` total: `16,576 LOC` across UI, utils, workers, and routing (`src/components/*.tsx` + `App.tsx` = `5,909 LOC`). |
| **`parallelCorridors` winding (R5)** | ✅ **Verified** | `parallelCorridors.ts:107–172` enforces one canonical **North → South** (`dLat > 0`) orientation per chain. In test #1, `n5.lat (40.725) > n1.lat (40.720)`, so `keepOrder = false` orients **every** edge uniformly `n5 → n4 → n3 → n2 → n1` with zero flip at `n3`. The defect is strictly in test #1's forward-only loop assertion. |
| **Source freeze (B4)** | ✅ **Frozen** | Local tag `merge-base/vneon-2027-01-01` created on `9d03124` in `derivee-transit-Vneon`. Nothing pushed to Vneon. |

---

## 2. Canonical Identity & Units Contract (Addresses B2, R1, R3)

Every PR in this merge obeys four invariants:

1. **Canonical Stop Identity:** `StopItem.gtfs_id` (`string`, GTFS `stop_id` / `parent_station`) is the **sole** durable cross-layer identity.
   - On OPFS/JSON load of `stopsMap: Map<number, StopItem>`, build one O(1) bidirectional index:
     - `gtfsIdToStopNum: Map<string, number>`
     - `stopNumToGtfsId: Map<number, string>`
   - Pack-compiled integer `StopItem.id` stays internal to WASM routing queries only (never persisted durably in new storage schemas).
2. **City-Pack Metadata Boundary:** Vneon human slugs (`'bergen-fg'`, `'gct-42'`) are **never** used as core routing IDs. Any future city-pack geometry maps `slug → gtfsParentIds[]` inside city-specific config.
3. **Canonical Internal Units:**
   - **Time:** integer/float **seconds since midnight** (`nowSec`, `departure_time`, `arrival_time`). Adapt ported pure helpers at their boundary — e.g., `ADR-008` holds `remainingMin` when `Math.floor(nowSec / 60) <= Math.floor(depSec / 60)`.
   - **Coordinates:** `{ lat, lon }` inside `StopItem` / routing core (`Coordinates` at API boundary remains `{ lat, lng }` only where existing `DeriveeWeb` contracts already define it).
4. **Multi-City Separation (R3):**
   - **Core (city-agnostic):** `ADR-007`, `ADR-008`, `selectCatchableApproachingTrips`, Pareto tags, `isPlaceholderExitLabel`, `vehicleCulling.ts`, `parallelCorridors.ts`, `favorites v2`, Nominatim formatting.
   - **City-config (`CityTransitConfig`, keyed by `cityId`):** bridge portals, river barrier polygons, car-length consist tables (`G: 4–5`, `7: 11`, etc.), grid bearing, bounding box (replaces `isValidNycCoord`), `stationShapes`, `trackShapes`. Non-NYC cities fall back cleanly to empty/default configs.

---

## 3. Non-Destructive `derivee_favorites_v2` Migration Spec (Addresses B3)

- **New key:** `FAVORITES_STORAGE_KEY_V2 = 'derivee_favorites_v2'`
- **Legacy key:** `'derivee_favorites_v1'` — **never overwritten or deleted** (keeps rollbacks safe).
- **v2 Record Shape:**
  ```ts
  export interface SavedFavoriteV2 {
    id: string;             // e.g. 'stop:gtfs:L01' | 'place:...' | 'dock:...'
    kind: 'stop' | 'place' | 'dock';
    name: string;
    subtitle: string;
    lat: number;
    lng: number;
    gtfsStopId?: string;    // durable cross-pack identity (preferred)
    legacyStopId?: number;  // transient fallback for un-enriched v1 rows
    dockId?: string;
    savedAt: number;
  }
  ```
- **One-way migration on startup (when `v2` is absent and `v1` exists):**
  1. Parse `v1` defensively (reject non-array / malformed entries).
  2. For each `stop` favorite: look up `stopsMap.get(entry.stopId)?.gtfs_id`; if `stopsMap` isn't loaded or index shifted, fall back to nearest stop within `75m` (or keep `legacyStopId` until `stopsMap` loads).
  3. Set `savedAt: Date.now()` and write `derivee_favorites_v2`, leaving `derivee_favorites_v1` untouched.
  4. Resolve endpoints from `gtfsStopId` via `gtfsIdToStopNum` first, falling back to coordinate match only if missing.

---

## 4. Revised Atomic PR Sequence (Addresses B5, R4, R6, R7, S2–S5, MC5–MC7)

All PRs target `walshkang/derivee` (`feat/*` branches off `main`). Keep `derivee-transit-Vneon` frozen at `merge-base/vneon-2027-01-01` (`9d03124`).

| PR | Branch / Scope | Changes | Verification Gate |
| --- | --- | --- | --- |
| **PR 1a** | `feat/pin-maplibre-6-19` | Pin `maplibre-gl` strictly to `6.19.0` in `DeriveeWeb/package.json` in isolation (no other changes). | `npm run build` + `npm test` (`maplibreWorkerRegression`, PMTiles protocol) + `verify-precache.js` |
| **PR 1b** | `feat/contracts-geocode-arch` | Additive union on `src/api/contracts.ts` & `src/api/client.ts` (keep `DeltaResponse` & `fetchDeltaReliability`); port `9d03124` Nominatim `addressdetails=1` + `formatCategory` into `workers/derivee-api/src/live.ts` with `caches.default` TTL (300s) & compliant `User-Agent` (MC5); add `node --test` `architecture.test.ts` fitness checks (S4) + bundle byte budget check in `verify-precache.js` (MC6). | `DeriveeWeb` `npm test` + `npm run build` + `workers/derivee-api` `npm test` |
| **PR 2a** | `feat/identity-favorites-v2` | Add `gtfsIdToStopNum` / `stopNumToGtfsId` pack-load index + `derivee_favorites_v2` non-destructive migration (Section 2 & 3). | Unit tests covering v1→v2 migration, rollback preservation, cross-pack `gtfsStopId` re-binding, invalid JSON |
| **PR 2b** | `feat/routing-trust-invariants` | Port `ADR-007` corridor-signature selection stability **wired directly into `mergeHydratedItineraries`** (`useRouteHydration.ts`, R7), `ADR-008` minute-flooring (seconds-based), `selectCatchableApproachingTrips`, and `'Fastest'` vs `'Fastest transit'` Pareto tags. No `TimeBucketProfile` or GTFS JSON (R1). | Unit tests under `strict: true` + `noUnusedLocals: true` (`node --test`, `.ts` extensions) |
| **PR 2c** | `feat/boarding-coach-accessibility` | Update `boardingCoach.ts` (per-line consist lengths behind `CityTransitConfig`, `isPlaceholderExitLabel()`, rail-only car-zone gating) and `accessibility.ts` (**preserve `DeriveeWeb` exported signatures** or update all callers atomically). | `boardingCoach.test.ts` + `accessibility.test.ts` + full `npm test` |
| **PR 2d** | `feat/street-routing-barriers` | 3-way merge lower-harbor East/Hudson River barrier vertices from Vneon (`a8bc0a8`) into `DeriveeWeb/src/routing/streetRouting.ts` while preserving `hasStairs`, `DockGateResult`, `TransitResnap*`, and `street.ts` parity. Move NYC bridge portals/barriers behind city config (`cityId`). | `streetRouting.test.ts` + `workers/derivee-api` `streetAndLive.test.ts` |
| **PR 3** | `feat/worker-live-alerts` | Add **`GET /api/live/alerts` ONLY** (defer `/api/live/mta` per S2) to `workers/derivee-api/`, cached via **`caches.default` with `stale-while-revalidate`** (zero KV required, no isolate-only `Map`, no 8-feed fan-out). | Worker Miniflare tests (hit, miss, 500 fallback, malformed JSON, zero-KV) |
| **PR 4a** | `feat/map-culling-corridors` | Port `vehicleCulling.ts` (screen-space bunching hysteresis) and `parallelCorridors.ts` (with fixed test #1 accepting uniform `n5→n1` North→South winding, plus explicit check of left/right normal ordering in `TransitOverlays`). Defer `stationShapes` / `trackShapes` until city-pack geometry loader exists (S3). | `parallelCorridors.test.ts` + `transitOverlays.test.ts` + `mapStyleSpec.test.ts` + `tileProtocol.test.ts` |
| **Gate → PR 5** | **Strategy Gate**, then `feat/live-go-parity` | **Pause before PR 5** to confirm whether `derivee-transit-Vneon` will be archived after this merge (avoids perpetual React→Preact 2x rewrite treadmill, R8). Then port targeted Preact + CSS-token parity (`LiveGoView` `LEG X/Y` / `+Xm wait` / `ADR-008`, `PlaceInspectorCard` subtitles, `MapControlsOverlay`). | `INVARIANTS.md` scroll/gesture tests, `pointerEventsAllowlist`, `themeTokens`, `visualSpecCompliance`, `verify-precache.js`, Playwright (`1440×900` Light/Dark + `390×844` mobile, `0` console errors) |

---

## 5. Post-Merge Delta Catch-Up
After PR 4a/5 land, review any newer commits made on `derivee-transit-Vneon` while this merge ran using:
```bash
git diff merge-base/vneon-2027-01-01..origin/main
```
Cherry-pick only verified domain fixes through the same PR gates.

---

## 6. Hard Guardrails (Never Do in This Merge)
- Do **not** push cleanup commits to `derivee-transit-Vneon` `main`.
- Do **not** import `gtfsSubwayData.json`, `gtfsRegionalData.json`, or `TimeBucketProfile` into `DeriveeWeb`.
- Do **not** copy `public/assets/aistudio/` or `public/maplibre-gl-worker.mjs`.
- Do **not** port `src/server/mtaGtfsRt.ts` (8-feed `Promise.all`) into `workers/derivee-api/`.
- Do **not** mutate `'derivee_favorites_v1'` in place.
- Do **not** break `DeriveeWeb`'s `strict: true`, `noUnusedLocals: true`, `.ts` ESM imports, or `INVARIANTS.md` nested `BottomSheet` scroll/gesture contract.
