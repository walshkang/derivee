import type { StopItem } from '../types/routing.ts';
import type { RouteEndpoint } from '../types/streetRouting.ts';

export type FavoriteKind = 'stop' | 'place' | 'dock';

export interface SavedFavorite {
  id: string;
  kind: FavoriteKind;
  name: string;
  subtitle: string;
  lat: number;
  lng: number;
  stopId?: number;
}

export const FAVORITES_STORAGE_KEY = 'derivee_favorites_v1';
const MAX_FAVORITES = 12;

export function loadFavorites(
  storage: Pick<Storage, 'getItem'> | undefined = typeof localStorage !== 'undefined'
    ? localStorage
    : undefined
): SavedFavorite[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(FAVORITES_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is SavedFavorite =>
          Boolean(
            item &&
              typeof item.id === 'string' &&
              typeof item.name === 'string' &&
              typeof item.lat === 'number' &&
              typeof item.lng === 'number'
          )
      )
      .slice(0, MAX_FAVORITES);
  } catch {
    return [];
  }
}

export function persistFavorites(
  items: SavedFavorite[],
  storage: Pick<Storage, 'setItem'> | undefined = typeof localStorage !== 'undefined'
    ? localStorage
    : undefined
): void {
  if (!storage) return;
  try {
    storage.setItem(FAVORITES_STORAGE_KEY, JSON.stringify(items.slice(0, MAX_FAVORITES)));
  } catch {
    // Ignore quota / privacy mode write errors cleanly
  }
}

export function toggleFavoriteItem(
  current: SavedFavorite[],
  item: SavedFavorite
): SavedFavorite[] {
  const exists = current.some(
    (entry) =>
      entry.id === item.id ||
      (item.stopId !== undefined && entry.stopId !== undefined && entry.stopId === item.stopId)
  );
  if (exists) {
    return current.filter(
      (entry) =>
        entry.id !== item.id &&
        !(item.stopId !== undefined && entry.stopId !== undefined && entry.stopId === item.stopId)
    );
  }
  return [item, ...current].slice(0, MAX_FAVORITES);
}

export function isFavoriteEndpoint(
  list: SavedFavorite[],
  endpoint: RouteEndpoint | null
): boolean {
  if (!endpoint || endpoint.kind === 'gps') return false;
  if (endpoint.stopId !== undefined) {
    return list.some((entry) => entry.stopId === endpoint.stopId);
  }
  const targetId = buildFavoriteId(endpoint.kind === 'stop' ? 'stop' : 'place', endpoint.label, endpoint.lat, endpoint.lng, endpoint.stopId);
  return list.some((entry) => entry.id === targetId || entry.name === endpoint.label);
}

export function buildFavoriteId(
  kind: FavoriteKind,
  name: string,
  lat: number,
  lng: number,
  stopId?: number
): string {
  if (stopId !== undefined) return `stop:${stopId}`;
  const slug = name.trim().toLowerCase().replace(/\s+/g, '-').slice(0, 40) || 'pin';
  return `${kind}:${slug}:${lat.toFixed(4)}:${lng.toFixed(4)}`;
}

export function endpointToFavorite(
  endpoint: RouteEndpoint,
  stopsMap?: Map<number, StopItem>
): SavedFavorite | null {
  if (endpoint.kind === 'gps') return null;
  const resolvedStop =
    endpoint.stopId !== undefined ? stopsMap?.get(endpoint.stopId) : undefined;
  const lat = resolvedStop?.lat ?? endpoint.lat;
  const lng = resolvedStop?.lon ?? endpoint.lng;
  const name = endpoint.label || resolvedStop?.name || 'Saved Place';
  const kind: FavoriteKind = endpoint.kind === 'stop' ? 'stop' : 'place';
  return {
    id: buildFavoriteId(kind, name, lat, lng, endpoint.stopId),
    kind,
    name,
    subtitle: kind === 'stop' ? 'Transit Station' : 'Saved Place',
    lat,
    lng,
    stopId: endpoint.stopId,
  };
}

export function favoriteToEndpoint(fav: SavedFavorite): RouteEndpoint {
  return {
    kind: fav.stopId !== undefined ? 'stop' : 'geocode',
    label: fav.name,
    lat: fav.lat,
    lng: fav.lng,
    stopId: fav.stopId,
  };
}
