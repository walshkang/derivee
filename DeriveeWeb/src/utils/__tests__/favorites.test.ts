import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { StopItem } from '../../types/routing.ts';
import { buildStopIdentityIndex, findNearestStopWithinMeters } from '../stopIdentity.ts';
import {
  FAVORITES_STORAGE_KEY,
  FAVORITES_STORAGE_KEY_V2,
  loadFavorites,
  persistFavorites,
  toggleFavoriteItem,
  isFavoriteEndpoint,
  endpointToFavorite,
  favoriteToEndpoint,
  migrateFavoritesV1ToV2,
  enrichFavoritesWithStops,
  type SavedFavorite,
} from '../favorites.ts';

function createMemoryStorage(initial?: Record<string, string>) {
  const store = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    store,
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
  };
}

function makeSampleStopsMap(): Map<number, StopItem> {
  return new Map<number, StopItem>([
    [42, { id: 42, name: 'Times Sq-42 St', lat: 40.7559, lon: -73.9871, gtfs_id: '127' }],
    [108, { id: 108, name: 'Union Sq-14 St', lat: 40.7357, lon: -73.9906, gtfs_id: '635' }],
    [200, { id: 200, name: 'Far Away Stop', lat: 40.81, lon: -73.94, gtfs_id: 'A15' }],
  ]);
}

describe('stopIdentity bidirectional index', () => {
  it('builds O(1) gtfsId <-> stopNum maps and bounds nearest-stop search to 75m', () => {
    const stopsMap = makeSampleStopsMap();
    const idx = buildStopIdentityIndex(stopsMap);

    assert.equal(idx.gtfsIdToStopNum.get('127'), 42);
    assert.equal(idx.stopNumToGtfsId.get(42), '127');
    assert.equal(idx.gtfsIdToStopNum.get('635'), 108);
    assert.equal(idx.stopNumToGtfsId.get(108), '635');

    // ~25m away from Union Sq matches
    const near = findNearestStopWithinMeters(stopsMap, 40.7359, -73.9906, 75);
    assert.equal(near?.gtfs_id, '635');

    // ~150m away fails strict 75m bound
    const far = findNearestStopWithinMeters(stopsMap, 40.7372, -73.9906, 75);
    assert.equal(far, null);

    // Zero coords never snap
    assert.equal(findNearestStopWithinMeters(stopsMap, 0, 0, 75), null);
  });
});

describe('favorites v2 persistence and non-destructive migration', () => {
  it('loads empty array safely when storage is empty or malformed', () => {
    const empty = createMemoryStorage();
    assert.deepEqual(loadFavorites(empty), []);

    const badV1 = createMemoryStorage({ [FAVORITES_STORAGE_KEY]: '{bad-json' });
    assert.deepEqual(loadFavorites(badV1), []);
    assert.equal(badV1.store.has(FAVORITES_STORAGE_KEY_V2), false);

    const nonArrayV1 = createMemoryStorage({ [FAVORITES_STORAGE_KEY]: '{"id":"stop:1"}' });
    assert.deepEqual(loadFavorites(nonArrayV1), []);

    const badV2FallsBackToV1 = createMemoryStorage({
      [FAVORITES_STORAGE_KEY_V2]: 'not-json',
      [FAVORITES_STORAGE_KEY]: JSON.stringify([
        { id: 'place:park', kind: 'place', name: 'Park', subtitle: 'Park', lat: 40.72, lng: -73.95 },
      ]),
    });
    const loaded = loadFavorites(badV2FallsBackToV1, undefined, 1700000000);
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].savedAt, 1700000000);
  });

  it('migrates v1 -> v2 one-way without overwriting or deleting derivee_favorites_v1', () => {
    const v1Raw = JSON.stringify([
      {
        id: 'stop:42',
        kind: 'stop',
        name: 'Times Sq-42 St',
        subtitle: 'Transit Station',
        lat: 40.7559,
        lng: -73.9871,
        stopId: 42,
      },
      {
        id: 'stop:999',
        kind: 'stop',
        name: 'Shifted Union Sq',
        subtitle: 'Transit Station',
        lat: 40.7358,
        lng: -73.9906,
        stopId: 999,
      },
      {
        id: 'station:L01',
        kind: 'stop',
        name: '8 Ave',
        subtitle: 'Subway Station',
        lat: 0,
        lng: 0,
      },
      // malformed entry should be dropped
      { id: 'bad', name: 123, lat: NaN, lng: -73.9 },
    ]);
    const storage = createMemoryStorage({ [FAVORITES_STORAGE_KEY]: v1Raw });
    const stopsMap = makeSampleStopsMap();

    const migrated = loadFavorites(storage, stopsMap, 1700001234);

    // Legacy v1 key MUST stay byte-for-byte intact for safe rollback
    assert.equal(storage.getItem(FAVORITES_STORAGE_KEY), v1Raw);

    // v2 key written with durable gtfsStopId and savedAt
    const rawV2 = storage.getItem(FAVORITES_STORAGE_KEY_V2);
    assert.ok(rawV2);
    const parsedV2 = JSON.parse(rawV2);
    assert.equal(parsedV2.length, 3);
    assert.equal('stopId' in parsedV2[0], false);

    assert.equal(migrated[0].id, 'stop:gtfs:127');
    assert.equal(migrated[0].gtfsStopId, '127');
    assert.equal(migrated[0].legacyStopId, 42);
    assert.equal(migrated[0].savedAt, 1700001234);

    // Index shifted (999 absent) -> fell back to nearest stop within 75m (635)
    assert.equal(migrated[1].id, 'stop:gtfs:635');
    assert.equal(migrated[1].gtfsStopId, '635');
    assert.equal(migrated[1].legacyStopId, 999);

    // station:L01 prefix preserved as durable gtfsStopId even without pack entry
    assert.equal(migrated[2].id, 'stop:gtfs:L01');
    assert.equal(migrated[2].gtfsStopId, 'L01');
  });

  it('keeps legacyStopId when stopsMap is not loaded yet and enriches later once loaded', () => {
    const v1 = [
      {
        id: 'stop:42',
        kind: 'stop',
        name: 'Times Sq-42 St',
        subtitle: 'Transit Station',
        lat: 40.7559,
        lng: -73.9871,
        stopId: 42,
      },
    ];
    const migratedEarly = migrateFavoritesV1ToV2(v1, undefined, 1700000000);
    assert.equal(migratedEarly[0].gtfsStopId, undefined);
    assert.equal(migratedEarly[0].legacyStopId, 42);

    const enriched = enrichFavoritesWithStops(migratedEarly, makeSampleStopsMap());
    assert.equal(enriched.changed, true);
    assert.equal(enriched.items[0].id, 'stop:gtfs:127');
    assert.equal(enriched.items[0].gtfsStopId, '127');
  });

  it('re-binds favorites across pack rebuilds via gtfsStopId even when integer IDs change', () => {
    const rebuiltPack = new Map<number, StopItem>([
      // Integer ID changed from 42 -> 777 across pack rebuild
      [777, { id: 777, name: 'Times Sq-42 St', lat: 40.7559, lon: -73.9871, gtfs_id: '127' }],
    ]);
    const idx = buildStopIdentityIndex(rebuiltPack);
    const fav: SavedFavorite = {
      id: 'stop:gtfs:127',
      kind: 'stop',
      name: 'Times Sq-42 St',
      subtitle: 'Transit Station',
      lat: 40.7559,
      lng: -73.9871,
      gtfsStopId: '127',
      legacyStopId: 42,
      savedAt: 1700000000,
    };

    const ep = favoriteToEndpoint(fav, rebuiltPack, idx);
    assert.equal(ep.kind, 'stop');
    assert.equal(ep.stopId, 777);
    assert.equal(isFavoriteEndpoint([fav], ep, rebuiltPack), true);
  });

  it('toggles favorites on and off and round-trips through v2 storage', () => {
    const storage = createMemoryStorage();
    const item: SavedFavorite = {
      id: 'stop:gtfs:127',
      kind: 'stop',
      name: 'Times Sq-42 St',
      subtitle: 'Transit Station',
      lat: 40.7559,
      lng: -73.9871,
      gtfsStopId: '127',
      savedAt: 1700000000,
    };

    const added = toggleFavoriteItem([], item);
    assert.equal(added.length, 1);
    persistFavorites(added, storage);
    assert.equal(storage.store.has(FAVORITES_STORAGE_KEY), false);

    const loaded = loadFavorites(storage);
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].gtfsStopId, '127');

    const removed = toggleFavoriteItem(loaded, item);
    assert.equal(removed.length, 0);
  });

  it('matches and converts RouteEndpoint <-> SavedFavorite cleanly', () => {
    const stopsMap = makeSampleStopsMap();
    const ep = {
      kind: 'geocode' as const,
      label: 'Union Square Park',
      lat: 40.7359,
      lng: -73.9906,
    };
    const fav = endpointToFavorite(ep, stopsMap, 1700000000);
    assert.ok(fav);
    assert.equal(fav.kind, 'place');
    assert.equal(fav.savedAt, 1700000000);
    assert.equal(isFavoriteEndpoint([fav], ep), true);
    assert.equal(isFavoriteEndpoint([], ep), false);
    assert.equal(
      isFavoriteEndpoint([fav], { kind: 'gps', label: 'My Location', lat: 40.7, lng: -73.9 }),
      false
    );

    const roundTrip = favoriteToEndpoint(fav);
    assert.equal(roundTrip.label, 'Union Square Park');
    assert.equal(roundTrip.kind, 'geocode');

    const stopEp = {
      kind: 'stop' as const,
      label: 'Times Sq-42 St',
      lat: 40.7559,
      lng: -73.9871,
      stopId: 42,
    };
    const stopFav = endpointToFavorite(stopEp, stopsMap, 1700000000);
    assert.ok(stopFav);
    assert.equal(stopFav.id, 'stop:gtfs:127');
    assert.equal(stopFav.gtfsStopId, '127');
    assert.equal(stopFav.legacyStopId, undefined);
  });
});
