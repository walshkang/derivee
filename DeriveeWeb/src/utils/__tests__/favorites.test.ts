import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  loadFavorites,
  persistFavorites,
  toggleFavoriteItem,
  isFavoriteEndpoint,
  endpointToFavorite,
  favoriteToEndpoint,
  type SavedFavorite,
} from '../favorites.ts';

describe('favorites persistence and endpoint conversion', () => {
  it('loads empty array safely when storage is empty or malformed', () => {
    const store = new Map<string, string>();
    assert.deepEqual(loadFavorites({ getItem: (k) => store.get(k) ?? null }), []);
    store.set('derivee_favorites_v1', '{bad-json');
    assert.deepEqual(loadFavorites({ getItem: (k) => store.get(k) ?? null }), []);
  });

  it('toggles favorites on and off and round-trips through storage', () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
    };
    const item: SavedFavorite = {
      id: 'stop:42',
      kind: 'stop',
      name: 'Times Sq-42 St',
      subtitle: 'Transit Station',
      lat: 40.7559,
      lng: -73.9871,
      stopId: 42,
    };

    const added = toggleFavoriteItem([], item);
    assert.equal(added.length, 1);
    persistFavorites(added, storage);
    const loaded = loadFavorites(storage);
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].name, 'Times Sq-42 St');

    const removed = toggleFavoriteItem(loaded, item);
    assert.equal(removed.length, 0);
  });

  it('matches and converts RouteEndpoint <-> SavedFavorite cleanly', () => {
    const ep = {
      kind: 'geocode' as const,
      label: 'Union Square Park',
      lat: 40.7359,
      lng: -73.9906,
    };
    const fav = endpointToFavorite(ep);
    assert.ok(fav);
    assert.equal(fav.kind, 'place');
    assert.equal(isFavoriteEndpoint([fav], ep), true);
    assert.equal(isFavoriteEndpoint([], ep), false);
    assert.equal(
      isFavoriteEndpoint([fav], { kind: 'gps', label: 'My Location', lat: 40.7, lng: -73.9 }),
      false
    );

    const roundTrip = favoriteToEndpoint(fav);
    assert.equal(roundTrip.label, 'Union Square Park');
    assert.equal(roundTrip.kind, 'geocode');
  });
});
