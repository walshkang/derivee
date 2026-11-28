import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { fetchStreetRoutesBatch } from '../api/client.ts';
import type { StreetLegRequest } from '../api/contracts.ts';
import {
  getCacheKeyForStreetLeg,
  reconcileStreetLegsWithItinerary,
} from '../routing/streetRouting.ts';
import type {
  MultimodalItinerary,
  StreetLegHydrationResult,
  StreetLegSpec,
} from '../types/streetRouting.ts';

const IDB_NAME = 'derivee_street_cache';
const IDB_STORE = 'legs';
const MAX_LOCAL_ENTRIES = 2000;
const CLIENT_TIMEOUT_MS = 1200;

interface StoredLegEntry {
  key: string;
  updatedAt: number;
  result: StreetLegHydrationResult;
}

const memoryStreetCache = new Map<string, StreetLegHydrationResult>();

function openStreetCacheDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          const store = db.createObjectStore(IDB_STORE, { keyPath: 'key' });
          store.createIndex('updatedAt', 'updatedAt', { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function readCachedLegs(
  keys: string[]
): Promise<Record<string, StreetLegHydrationResult>> {
  const hits: Record<string, StreetLegHydrationResult> = {};
  const missing: string[] = [];

  for (const key of keys) {
    const mem = memoryStreetCache.get(key);
    if (mem) hits[key] = mem;
    else missing.push(key);
  }
  if (missing.length === 0) return hits;

  const db = await openStreetCacheDb();
  if (!db) return hits;

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const store = tx.objectStore(IDB_STORE);
      for (const key of missing) {
        const getReq = store.get(key);
        getReq.onsuccess = () => {
          const row = getReq.result as StoredLegEntry | undefined;
          if (row?.result) {
            memoryStreetCache.set(key, row.result);
            hits[key] = row.result;
          }
        };
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });

  return hits;
}

async function writeCachedLegs(results: StreetLegHydrationResult[]): Promise<void> {
  const now = Date.now();
  for (const res of results) {
    memoryStreetCache.set(res.key, res);
  }
  const db = await openStreetCacheDb();
  if (!db) return;

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      const store = tx.objectStore(IDB_STORE);
      for (const res of results) {
        const entry: StoredLegEntry = { key: res.key, updatedAt: now, result: res };
        store.put(entry);
      }
      const countReq = store.count();
      countReq.onsuccess = () => {
        const excess = countReq.result - MAX_LOCAL_ENTRIES;
        if (excess > 0) {
          const idx = store.index('updatedAt');
          let removed = 0;
          const cursorReq = idx.openCursor();
          cursorReq.onsuccess = () => {
            const cursor = cursorReq.result;
            if (cursor && removed < excess) {
              cursor.delete();
              removed++;
              cursor.continue();
            }
          };
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

function gatherStreetLegs(itin: MultimodalItinerary): StreetLegSpec[] {
  const out: StreetLegSpec[] = [];
  if (itin.accessLeg) out.push(itin.accessLeg);
  if (itin.directLeg) out.push(itin.directLeg);
  if (itin.transferStreetLegs) {
    for (const k of Object.keys(itin.transferStreetLegs)) {
      out.push(itin.transferStreetLegs[Number(k)]);
    }
  }
  if (itin.egressLeg) out.push(itin.egressLeg);
  return out;
}

/**
 * Pure helper to merge hydrated street results across itineraries with 90s Pareto hysteresis.
 */
export function mergeHydratedItineraries(
  phase1Itineraries: MultimodalItinerary[],
  hydratedMap: Record<string, StreetLegHydrationResult>,
  resnappedByItineraryId?: Record<string, MultimodalItinerary>
): MultimodalItinerary[] {
  if (phase1Itineraries.length === 0) return [];
  const merged: Array<{ origIdx: number; itin: MultimodalItinerary }> = [];

  for (let idx = 0; idx < phase1Itineraries.length; idx++) {
    const base = phase1Itineraries[idx];
    const workerResnapped = resnappedByItineraryId?.[base.id];
    const sourceItin = workerResnapped ?? base;
    const res = reconcileStreetLegsWithItinerary(sourceItin, hydratedMap);
    if (res.itinerary) {
      merged.push({ origIdx: idx, itin: res.itinerary });
    }
  }

  // Sort by arrivalTime, applying 90s hysteresis relative to original rank to prevent visual jitter
  merged.sort((a, b) => {
    const diffSec = a.itin.arrivalTime - b.itin.arrivalTime;
    if (Math.abs(diffSec) <= 90) {
      return a.origIdx - b.origIdx;
    }
    return diffSec || a.itin.transferCount - b.itin.transferCount;
  });

  return merged.map((m) => m.itin);
}

export interface RouteHydrationOptions {
  enabled: boolean;
  onMissedTransitBoard?: (
    itinerary: MultimodalItinerary,
    requiredReadyTimestamp: number
  ) => Promise<MultimodalItinerary | null>;
}

/**
 * Phase 2 Asynchronous Street & Bike Route Hydration Hook.
 * Deduplicates street legs (max 16), hits IndexedDB LRU (`derivee_street_cache`),
 * batches misses via `POST /api/route/street` with 1.2s timeout, and performs
 * zero-jolt ETA Re-Snap without calling fitBounds.
 */
export function useRouteHydration(
  phase1Itineraries: MultimodalItinerary[],
  options: RouteHydrationOptions
): {
  itineraries: MultimodalItinerary[];
  hydrationStatus: 'idle' | 'hydrating' | 'snapped' | 'offline';
} {
  const [hydratedMap, setHydratedMap] = useState<
    Record<string, StreetLegHydrationResult>
  >({});
  const [resnappedMap, setResnappedMap] = useState<
    Record<string, MultimodalItinerary>
  >({});
  const [hydrationStatus, setHydrationStatus] = useState<
    'idle' | 'hydrating' | 'snapped' | 'offline'
  >('idle');

  const requestLegs = useMemo<StreetLegRequest[]>(() => {
    if (!options.enabled || phase1Itineraries.length === 0) return [];
    const unique = new Map<string, StreetLegRequest>();
    for (const itin of phase1Itineraries.slice(0, 5)) {
      for (const leg of gatherStreetLegs(itin)) {
        if (unique.size >= 16) break;
        if (leg.hydrationStatus === 'snapped') continue;
        const key = getCacheKeyForStreetLeg(leg);
        if (!key || unique.has(key)) continue;
        unique.set(key, {
          key,
          mode: leg.mode,
          from: leg.fromCoord,
          to: leg.toCoord,
          fromSnapId: leg.fromSnapId,
          toSnapId: leg.toSnapId,
          avoidStairs: leg.avoidStairs,
        });
      }
    }
    return [...unique.values()];
  }, [options.enabled, phase1Itineraries]);

  const batchSignature = useMemo(
    () => requestLegs.map((l) => l.key).join('|'),
    [requestLegs]
  );

  const activeRequestIdRef = useRef(0);
  const resnapCallbackRef = useRef(options.onMissedTransitBoard);
  resnapCallbackRef.current = options.onMissedTransitBoard;

  useEffect(() => {
    if (!options.enabled || requestLegs.length === 0) {
      setHydrationStatus('idle');
      return;
    }

    const reqId = ++activeRequestIdRef.current;
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), CLIENT_TIMEOUT_MS);
    let cancelled = false;

    const triggerResnapsIfNeeded = async (
      latestMap: Record<string, StreetLegHydrationResult>
    ) => {
      const cb = resnapCallbackRef.current;
      if (!cb) return;
      for (const itin of phase1Itineraries) {
        if (cancelled || activeRequestIdRef.current !== reqId) return;
        const rec = reconcileStreetLegsWithItinerary(itin, latestMap);
        if (rec.missedFirstTransitBoard && rec.requiredReadyTimestamp !== undefined) {
          const updated = await cb(itin, rec.requiredReadyTimestamp);
          if (updated && !cancelled && activeRequestIdRef.current === reqId) {
            setResnappedMap((prev) => ({ ...prev, [itin.id]: updated }));
          }
        }
      }
    };

    const run = async () => {
      setHydrationStatus('hydrating');
      const keys = requestLegs.map((l) => l.key);
      const localHits = await readCachedLegs(keys);
      if (cancelled || activeRequestIdRef.current !== reqId) return;

      let combinedMap = { ...hydratedMap, ...localHits };
      if (Object.keys(localHits).length > 0) {
        setHydratedMap((prev) => ({ ...prev, ...localHits }));
      }

      const misses = requestLegs.filter((l) => !localHits[l.key]);
      if (misses.length === 0) {
        const anyReal = Object.values(localHits).some(
          (r) => r.provider !== 'fallback_grid'
        );
        setHydrationStatus(anyReal ? 'snapped' : 'offline');
        void triggerResnapsIfNeeded(combinedMap);
        return;
      }

      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        setHydrationStatus('offline');
        void triggerResnapsIfNeeded(combinedMap);
        return;
      }

      try {
        const res = await fetchStreetRoutesBatch(
          { legs: misses },
          controller.signal
        );
        if (cancelled || activeRequestIdRef.current !== reqId) return;

        const values = res ? Object.values(res.results) : [];
        if (values.length > 0 && res) {
          combinedMap = { ...combinedMap, ...res.results };
          setHydratedMap((prev) => ({ ...prev, ...res.results }));
          void writeCachedLegs(values);
          const anyReal = values.some((r) => r.provider !== 'fallback_grid');
          setHydrationStatus(anyReal ? 'snapped' : 'offline');
          void triggerResnapsIfNeeded(combinedMap);
        } else {
          setHydrationStatus('offline');
        }
      } catch {
        if (!cancelled && activeRequestIdRef.current === reqId) {
          setHydrationStatus('offline');
        }
      }
    };

    void run();

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      controller.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [batchSignature, options.enabled]);

  const itineraries = useMemo(
    () => mergeHydratedItineraries(phase1Itineraries, hydratedMap, resnappedMap),
    [phase1Itineraries, hydratedMap, resnappedMap]
  );

  return { itineraries, hydrationStatus };
}
