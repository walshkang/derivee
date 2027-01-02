import { haversineMeters } from '../routing/geoMath.ts';
import type { StopItem } from '../types/routing.ts';

export const FAVORITE_NEAREST_STOP_RADIUS_M = 75;

/**
 * O(1) bidirectional mapping between durable GTFS stop identity (`StopItem.gtfs_id`)
 * and transient WASM/pack integer stop numbers (`StopItem.id`).
 */
export interface StopIdentityIndex {
  gtfsIdToStopNum: Map<string, number>;
  stopNumToGtfsId: Map<number, string>;
}

export function buildStopIdentityIndex(
  stopsMap: Map<number, StopItem>
): StopIdentityIndex {
  const gtfsIdToStopNum = new Map<string, number>();
  const stopNumToGtfsId = new Map<number, string>();

  for (const [stopNum, stop] of stopsMap.entries()) {
    const gtfsId = stop.gtfs_id?.trim();
    if (!gtfsId) continue;
    stopNumToGtfsId.set(stopNum, gtfsId);
    if (!gtfsIdToStopNum.has(gtfsId)) {
      gtfsIdToStopNum.set(gtfsId, stopNum);
    }
  }

  return { gtfsIdToStopNum, stopNumToGtfsId };
}

export function findNearestStopWithinMeters(
  stopsMap: Map<number, StopItem>,
  lat: number,
  lng: number,
  maxMeters: number = FAVORITE_NEAREST_STOP_RADIUS_M
): StopItem | null {
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) {
    return null;
  }
  if (stopsMap.size === 0) return null;

  let bestStop: StopItem | null = null;
  let bestDist = maxMeters;

  for (const stop of stopsMap.values()) {
    if (!Number.isFinite(stop.lat) || !Number.isFinite(stop.lon)) continue;
    const d = haversineMeters({ lat, lng }, { lat: stop.lat, lng: stop.lon });
    if (d <= bestDist) {
      bestDist = d;
      bestStop = stop;
    }
  }

  return bestStop;
}

const DISAMBIGUATION_EXCLUDED_ROUTES = new Set(['6X', '7X', 'FX', 'CFV']);

/**
 * Return a rider-clear stop name when multiple stations share the same base name
 * (ported from Vneon 26fb887, e.g., "Canal St" -> "Canal St (J/Z/N/Q/R/W/6)").
 */
export function getDisambiguatedStopName(
  stop: Pick<StopItem, 'id' | 'name' | 'gtfs_id'>,
  allStops: ReadonlyArray<Pick<StopItem, 'id' | 'name' | 'gtfs_id'>>,
  routeLabelsByStopKey?: Map<string, string[]>
): string {
  const trimmed = stop.name.trim();
  if (/\([^)]*\)\s*$/.test(trimmed)) return trimmed;
  const base = trimmed.toLowerCase();

  let sameNameCount = 0;
  for (const s of allStops) {
    const otherBase = s.name.trim().toLowerCase().replace(/\s*\([^)]*\)\s*$/, '');
    if (otherBase === base) {
      sameNameCount++;
      if (sameNameCount > 1) break;
    }
  }
  if (sameNameCount <= 1) return trimmed;

  const routes =
    (stop.gtfs_id ? routeLabelsByStopKey?.get(stop.gtfs_id) : undefined) ??
    routeLabelsByStopKey?.get(String(stop.id)) ??
    [];
  const filtered = routes.filter(
    (r) => !DISAMBIGUATION_EXCLUDED_ROUTES.has(r.toUpperCase())
  );
  if (filtered.length === 0) return trimmed;
  return `${trimmed} (${filtered.slice(0, 7).join('/')})`;
}
