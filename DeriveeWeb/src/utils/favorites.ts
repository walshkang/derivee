import type { StopItem } from '../types/routing.ts';
import type { RouteEndpoint } from '../types/streetRouting.ts';
import {
  buildStopIdentityIndex,
  FAVORITE_NEAREST_STOP_RADIUS_M,
  findNearestStopWithinMeters,
  type StopIdentityIndex,
} from './stopIdentity.ts';

export type FavoriteKind = 'stop' | 'place' | 'dock';

/** Legacy v1 shape stored under `derivee_favorites_v1` (read-only during migration). */
export interface SavedFavoriteV1 {
  id: string;
  kind: FavoriteKind;
  name: string;
  subtitle: string;
  lat: number;
  lng: number;
  stopId?: number;
}

/** Durable v2 shape stored under `derivee_favorites_v2`. */
export interface SavedFavoriteV2 {
  id: string;
  kind: FavoriteKind;
  name: string;
  subtitle: string;
  lat: number;
  lng: number;
  gtfsStopId?: string;
  legacyStopId?: number;
  dockId?: string;
  savedAt: number;
}

export type SavedFavorite = SavedFavoriteV2;

export const FAVORITES_STORAGE_KEY = 'derivee_favorites_v1';
export const FAVORITES_STORAGE_KEY_V2 = 'derivee_favorites_v2';
const MAX_FAVORITES = 12;

function isValidKind(value: unknown): value is FavoriteKind {
  return value === 'stop' || value === 'place' || value === 'dock';
}

function isFiniteCoord(lat: unknown, lng: unknown): lat is number {
  return (
    typeof lat === 'number' &&
    typeof lng === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lng)
  );
}

function parseArrayDefensive(raw: string | null): unknown[] | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function extractGtfsFromLegacyId(id: string): string | undefined {
  if (id.startsWith('stop:gtfs:')) {
    const val = id.slice('stop:gtfs:'.length).trim();
    return val || undefined;
  }
  if (id.startsWith('station:')) {
    const val = id.slice('station:'.length).trim();
    return val || undefined;
  }
  return undefined;
}

function toV2Clean(item: SavedFavoriteV2): SavedFavoriteV2 {
  const out: SavedFavoriteV2 = {
    id: item.id,
    kind: item.kind,
    name: item.name,
    subtitle: item.subtitle,
    lat: item.lat,
    lng: item.lng,
    savedAt: item.savedAt,
  };
  if (item.gtfsStopId) out.gtfsStopId = item.gtfsStopId;
  if (item.legacyStopId !== undefined) out.legacyStopId = item.legacyStopId;
  if (item.dockId) out.dockId = item.dockId;
  return out;
}

function parseV2Entries(raw: string | null): SavedFavoriteV2[] | null {
  const parsed = parseArrayDefensive(raw);
  if (!parsed) return null;
  const out: SavedFavoriteV2[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (
      typeof rec.id !== 'string' ||
      typeof rec.name !== 'string' ||
      !isFiniteCoord(rec.lat, rec.lng)
    ) {
      continue;
    }
    const kind: FavoriteKind = isValidKind(rec.kind) ? rec.kind : 'place';
    const gtfsStopId =
      typeof rec.gtfsStopId === 'string' && rec.gtfsStopId.trim()
        ? rec.gtfsStopId.trim()
        : undefined;
    const legacyStopId =
      typeof rec.legacyStopId === 'number' && Number.isFinite(rec.legacyStopId)
        ? rec.legacyStopId
        : undefined;
    const dockId =
      typeof rec.dockId === 'string' && rec.dockId.trim()
        ? rec.dockId.trim()
        : undefined;
    const savedAt =
      typeof rec.savedAt === 'number' && Number.isFinite(rec.savedAt)
        ? rec.savedAt
        : Date.now();
    out.push(
      toV2Clean({
        id: rec.id,
        kind,
        name: rec.name,
        subtitle: typeof rec.subtitle === 'string' ? rec.subtitle : '',
        lat: rec.lat as number,
        lng: rec.lng as number,
        gtfsStopId,
        legacyStopId,
        dockId,
        savedAt,
      })
    );
  }
  return out.slice(0, MAX_FAVORITES);
}

export function migrateFavoritesV1ToV2(
  rawV1: unknown[],
  stopsMap?: Map<number, StopItem>,
  nowMs: number = Date.now()
): SavedFavoriteV2[] {
  const migrated: SavedFavoriteV2[] = [];

  for (const item of rawV1) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (
      typeof rec.id !== 'string' ||
      typeof rec.name !== 'string' ||
      !isFiniteCoord(rec.lat, rec.lng)
    ) {
      continue;
    }

    const legacyStopId =
      typeof rec.stopId === 'number' && Number.isFinite(rec.stopId)
        ? rec.stopId
        : undefined;
    const kind: FavoriteKind = isValidKind(rec.kind)
      ? rec.kind
      : legacyStopId !== undefined
        ? 'stop'
        : 'place';
    const lat = rec.lat as number;
    const lng = rec.lng as number;

    let gtfsStopId: string | undefined;
    if (kind === 'stop') {
      gtfsStopId = extractGtfsFromLegacyId(rec.id);
      if (!gtfsStopId && legacyStopId !== undefined) {
        gtfsStopId = stopsMap?.get(legacyStopId)?.gtfs_id?.trim() || undefined;
      }
      if (!gtfsStopId && stopsMap && stopsMap.size > 0) {
        const nearest = findNearestStopWithinMeters(
          stopsMap,
          lat,
          lng,
          FAVORITE_NEAREST_STOP_RADIUS_M
        );
        gtfsStopId = nearest?.gtfs_id?.trim() || undefined;
      }
    }

    const id =
      kind === 'stop' && gtfsStopId ? `stop:gtfs:${gtfsStopId}` : rec.id;

    migrated.push(
      toV2Clean({
        id,
        kind,
        name: rec.name,
        subtitle: typeof rec.subtitle === 'string' ? rec.subtitle : kind === 'stop' ? 'Transit Station' : 'Saved Place',
        lat,
        lng,
        gtfsStopId,
        legacyStopId,
        savedAt: nowMs,
      })
    );
  }

  return migrated.slice(0, MAX_FAVORITES);
}

/**
 * Enrich any un-enriched v2 stop favorites once `stopsMap` finishes loading.
 * Returns `{ items, changed }` so callers only persist when a record actually improved.
 */
export function enrichFavoritesWithStops(
  items: SavedFavoriteV2[],
  stopsMap: Map<number, StopItem>
): { items: SavedFavoriteV2[]; changed: boolean } {
  if (stopsMap.size === 0 || items.length === 0) {
    return { items, changed: false };
  }
  let changed = false;
  const next = items.map((entry) => {
    if (entry.kind !== 'stop' || entry.gtfsStopId) return entry;
    let gtfsStopId = extractGtfsFromLegacyId(entry.id);
    if (!gtfsStopId && entry.legacyStopId !== undefined) {
      gtfsStopId = stopsMap.get(entry.legacyStopId)?.gtfs_id?.trim() || undefined;
    }
    if (!gtfsStopId) {
      const nearest = findNearestStopWithinMeters(
        stopsMap,
        entry.lat,
        entry.lng,
        FAVORITE_NEAREST_STOP_RADIUS_M
      );
      gtfsStopId = nearest?.gtfs_id?.trim() || undefined;
    }
    if (!gtfsStopId) return entry;
    changed = true;
    const resolved = [...stopsMap.values()].find((s) => s.gtfs_id === gtfsStopId);
    return toV2Clean({
      ...entry,
      id: `stop:gtfs:${gtfsStopId}`,
      gtfsStopId,
      lat: entry.lat === 0 && resolved ? resolved.lat : entry.lat,
      lng: entry.lng === 0 && resolved ? resolved.lon : entry.lng,
    });
  });

  return { items: next, changed };
}

/**
 * Non-destructive startup loader:
 * - Reads `derivee_favorites_v2` if present and valid.
 * - Otherwise performs one-way migration from `derivee_favorites_v1` and writes ONLY v2,
 *   leaving `derivee_favorites_v1` completely untouched for safe rollback.
 */
export function loadFavorites(
  storage: Partial<Pick<Storage, 'getItem' | 'setItem'>> | undefined = typeof localStorage !== 'undefined'
    ? localStorage
    : undefined,
  stopsMap?: Map<number, StopItem>,
  nowMs: number = Date.now()
): SavedFavoriteV2[] {
  if (!storage || typeof storage.getItem !== 'function') return [];
  try {
    const rawV2 = storage.getItem(FAVORITES_STORAGE_KEY_V2);
    const parsedV2 = parseV2Entries(rawV2);
    if (parsedV2 !== null) {
      if (stopsMap && stopsMap.size > 0) {
        const enriched = enrichFavoritesWithStops(parsedV2, stopsMap);
        if (enriched.changed && typeof storage.setItem === 'function') {
          persistFavorites(enriched.items, { setItem: storage.setItem.bind(storage) });
        }
        return enriched.items;
      }
      return parsedV2;
    }

    const rawV1 = storage.getItem(FAVORITES_STORAGE_KEY);
    const parsedV1 = parseArrayDefensive(rawV1);
    if (!parsedV1) return [];

    const migrated = migrateFavoritesV1ToV2(parsedV1, stopsMap, nowMs);
    if (typeof storage.setItem === 'function') {
      persistFavorites(migrated, { setItem: storage.setItem.bind(storage) });
    }
    return migrated;
  } catch {
    return [];
  }
}

export function persistFavorites(
  items: SavedFavoriteV2[],
  storage: Pick<Storage, 'setItem'> | undefined = typeof localStorage !== 'undefined'
    ? localStorage
    : undefined
): void {
  if (!storage) return;
  try {
    const sanitized = items.slice(0, MAX_FAVORITES).map(toV2Clean);
    storage.setItem(FAVORITES_STORAGE_KEY_V2, JSON.stringify(sanitized));
  } catch {
    // Ignore quota / privacy mode write errors cleanly
  }
}

function favoritesMatch(a: SavedFavoriteV2, b: SavedFavoriteV2): boolean {
  if (a.id === b.id) return true;
  if (a.gtfsStopId && b.gtfsStopId && a.gtfsStopId === b.gtfsStopId) return true;
  if (
    a.legacyStopId !== undefined &&
    b.legacyStopId !== undefined &&
    a.legacyStopId === b.legacyStopId
  ) {
    return true;
  }
  if (a.dockId && b.dockId && a.dockId === b.dockId) return true;
  return false;
}

export function toggleFavoriteItem(
  current: SavedFavoriteV2[],
  item: SavedFavoriteV2
): SavedFavoriteV2[] {
  const cleanItem = toV2Clean(item);
  const exists = current.some((entry) => favoritesMatch(entry, cleanItem));
  if (exists) {
    return current.filter((entry) => !favoritesMatch(entry, cleanItem));
  }
  return [cleanItem, ...current].slice(0, MAX_FAVORITES);
}

export function isFavoriteEndpoint(
  list: SavedFavoriteV2[],
  endpoint: RouteEndpoint | null,
  stopsMap?: Map<number, StopItem>
): boolean {
  if (!endpoint || endpoint.kind === 'gps') return false;
  const gtfsStopId =
    endpoint.stopId !== undefined
      ? stopsMap?.get(endpoint.stopId)?.gtfs_id?.trim() || undefined
      : undefined;
  if (gtfsStopId) {
    if (list.some((entry) => entry.gtfsStopId === gtfsStopId || entry.id === `stop:gtfs:${gtfsStopId}`)) {
      return true;
    }
  }
  if (endpoint.stopId !== undefined) {
    if (list.some((entry) => entry.legacyStopId === endpoint.stopId)) {
      return true;
    }
  }
  const targetId = buildFavoriteId(
    endpoint.kind === 'stop' ? 'stop' : 'place',
    endpoint.label,
    endpoint.lat,
    endpoint.lng,
    gtfsStopId,
    endpoint.stopId
  );
  return list.some((entry) => entry.id === targetId || entry.name === endpoint.label);
}

export function buildFavoriteId(
  kind: FavoriteKind,
  name: string,
  lat: number,
  lng: number,
  gtfsStopId?: string,
  legacyStopId?: number,
  dockId?: string
): string {
  if (kind === 'stop' && gtfsStopId) return `stop:gtfs:${gtfsStopId}`;
  if (kind === 'dock' && dockId) return `dock:${dockId}`;
  if (kind === 'stop' && legacyStopId !== undefined) return `stop:${legacyStopId}`;
  const slug = name.trim().toLowerCase().replace(/\s+/g, '-').slice(0, 40) || 'pin';
  return `${kind}:${slug}:${lat.toFixed(4)}:${lng.toFixed(4)}`;
}

export function endpointToFavorite(
  endpoint: RouteEndpoint,
  stopsMap?: Map<number, StopItem>,
  nowMs: number = Date.now()
): SavedFavoriteV2 | null {
  if (endpoint.kind === 'gps') return null;
  const resolvedStop =
    endpoint.stopId !== undefined ? stopsMap?.get(endpoint.stopId) : undefined;
  const lat = resolvedStop?.lat ?? endpoint.lat;
  const lng = resolvedStop?.lon ?? endpoint.lng;
  const name = endpoint.label || resolvedStop?.name || 'Saved Place';
  const kind: FavoriteKind = endpoint.kind === 'stop' ? 'stop' : 'place';
  const gtfsStopId =
    kind === 'stop' ? resolvedStop?.gtfs_id?.trim() || undefined : undefined;
  const legacyStopId =
    kind === 'stop' && !gtfsStopId ? endpoint.stopId : undefined;
  return toV2Clean({
    id: buildFavoriteId(kind, name, lat, lng, gtfsStopId, endpoint.stopId),
    kind,
    name,
    subtitle: kind === 'stop' ? 'Transit Station' : 'Saved Place',
    lat,
    lng,
    gtfsStopId,
    legacyStopId,
    savedAt: nowMs,
  });
}

export function resolveFavoriteStop(
  fav: SavedFavoriteV2,
  stopsMap?: Map<number, StopItem>,
  identityIndex?: StopIdentityIndex
): StopItem | undefined {
  if (!stopsMap || stopsMap.size === 0) return undefined;
  const idx = identityIndex ?? buildStopIdentityIndex(stopsMap);

  const gtfsKey = fav.gtfsStopId || extractGtfsFromLegacyId(fav.id);
  if (gtfsKey) {
    const stopNum = idx.gtfsIdToStopNum.get(gtfsKey);
    if (stopNum !== undefined) {
      const stop = stopsMap.get(stopNum);
      if (stop) return stop;
    }
  }

  if (fav.kind === 'stop') {
    const byCoord = findNearestStopWithinMeters(
      stopsMap,
      fav.lat,
      fav.lng,
      FAVORITE_NEAREST_STOP_RADIUS_M
    );
    if (byCoord) return byCoord;
  }

  if (fav.legacyStopId !== undefined && stopsMap.has(fav.legacyStopId)) {
    return stopsMap.get(fav.legacyStopId);
  }

  return undefined;
}

export function favoriteToEndpoint(
  fav: SavedFavoriteV2,
  stopsMap?: Map<number, StopItem>,
  identityIndex?: StopIdentityIndex
): RouteEndpoint {
  const resolvedStop = resolveFavoriteStop(fav, stopsMap, identityIndex);
  if (resolvedStop) {
    return {
      kind: 'stop',
      label: fav.name || resolvedStop.name,
      lat: resolvedStop.lat,
      lng: resolvedStop.lon,
      stopId: resolvedStop.id,
    };
  }
  return {
    kind: fav.kind === 'stop' ? 'stop' : 'geocode',
    label: fav.name,
    lat: fav.lat,
    lng: fav.lng,
    stopId: fav.legacyStopId,
  };
}
