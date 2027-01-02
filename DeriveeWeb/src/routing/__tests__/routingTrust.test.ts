import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  assignParetoTags,
  computeHeldRemainingMinutes,
  getItineraryCorridorSignature,
  getItinerarySummaryKey,
  resolveStableItinerarySelection,
  selectCatchableApproachingTrips,
} from '../routingTrust.ts';
import { mergeHydratedItinerariesWithSelection } from '../../hooks/useRouteHydration.ts';
import { getLiveRemainingMinutes } from '../../utils/liveNavigation.ts';
import type { MultimodalItinerary } from '../../types/streetRouting.ts';

const T0 = 1_700_000_400; // epoch seconds

function makeTransitItin(
  id: string,
  durationSec: number,
  routeId: number,
  boardId: number,
  exitId: number,
  overrides?: Partial<MultimodalItinerary>
): MultimodalItinerary {
  return {
    id,
    profile: 'fastest',
    profiles: ['fastest'],
    paretoTag: 'Fastest',
    departureTime: T0,
    arrivalTime: T0 + durationSec,
    durationSeconds: durationSec,
    durationMinutes: Math.round(durationSec / 60),
    transferCount: 0,
    isDeduped: false,
    totalWalkMinutes: 4,
    totalBikeMinutes: 0,
    usesBikeShare: false,
    hydrationState: 'heuristic',
    segments: [
      {
        board_stop_id: boardId,
        exit_stop_id: exitId,
        trip_id: 1,
        departure_time: T0 + 120,
        arrival_time: T0 + durationSec - 120,
        route_id: routeId,
        transfer_distance_m: 0,
        is_transfer: false,
      },
    ],
    ...overrides,
  };
}

function makeDirectBikeItin(
  id: string,
  durationSec: number,
  mode: 'bike' | 'ebike' | 'walk' = 'ebike'
): MultimodalItinerary {
  return {
    id,
    profile: 'fastest',
    profiles: ['fastest'],
    paretoTag: mode === 'walk' ? 'Direct Walk' : mode === 'ebike' ? 'E-Bike' : 'Citi Bike',
    departureTime: T0,
    arrivalTime: T0 + durationSec,
    durationSeconds: durationSec,
    durationMinutes: Math.round(durationSec / 60),
    transferCount: 0,
    isDeduped: false,
    totalWalkMinutes: mode === 'walk' ? Math.round(durationSec / 60) : 2,
    totalBikeMinutes: mode === 'walk' ? 0 : Math.round(durationSec / 60),
    usesBikeShare: mode !== 'walk',
    hydrationState: 'heuristic',
    segments: [],
    directLeg: {
      id: `direct-${id}`,
      kind: 'direct',
      mode,
      fromName: 'Origin',
      toName: 'Destination',
      fromCoord: { lat: 40.71, lng: -73.96 },
      toCoord: { lat: 40.68, lng: -73.95 },
      departureTime: T0,
      arrivalTime: T0 + durationSec,
      durationSeconds: durationSec,
      distanceMeters: 3000,
      coordinates: [
        [-73.96, 40.71],
        [-73.95, 40.68],
      ],
      steps: [],
      hydrationStatus: 'heuristic',
      streetProvider: 'fallback_grid',
    },
  };
}

describe('routingTrust invariants (PR 2b)', () => {
  it('assigns exactly one unique Fastest tag and Fastest transit when bike/walk wins', () => {
    const ebike = makeDirectBikeItin('ebike-1', 900, 'ebike'); // 15m (overall fastest)
    const transitFast = makeTransitItin('transit-1', 1500, 7, 10, 20); // 25m
    const transitSlow = makeTransitItin('transit-2', 2100, 4, 10, 30, {
      paretoTag: 'Fewest Transfers',
      transferCount: 1,
    });

    const tagged = assignParetoTags([transitSlow, transitFast, ebike]);
    assert.equal(tagged.filter((it) => it.paretoTag === 'Fastest').length, 1);
    assert.equal(tagged.find((it) => it.id === 'ebike-1')?.paretoTag, 'Fastest');
    assert.equal(tagged.find((it) => it.id === 'transit-1')?.paretoTag, 'Fastest transit');
    assert.equal(tagged.find((it) => it.id === 'transit-2')?.paretoTag, 'Fewest Transfers');

    // When transit wins overall, no 'Fastest transit' duplicate is emitted
    const fasterTransit = makeTransitItin('transit-win', 600, 7, 10, 20);
    const transitWins = assignParetoTags([ebike, fasterTransit, transitSlow]);
    assert.equal(transitWins.filter((it) => it.paretoTag === 'Fastest').length, 1);
    assert.equal(transitWins.filter((it) => it.paretoTag === 'Fastest transit').length, 0);
    assert.equal(transitWins.find((it) => it.id === 'transit-win')?.paretoTag, 'Fastest');
  });

  it('builds durable gtfs_id corridor signatures and preserves user choice (ADR-007)', () => {
    const gtfsMapV1 = new Map<number, string>([
      [10, 'G29'],
      [20, 'G33'],
      [30, 'L01'],
    ]);
    const gtfsMapV2 = new Map<number, string>([
      // Integer IDs changed across pack rebuild, durable gtfs_ids stayed identical
      [110, 'G29'],
      [220, 'G33'],
    ]);

    const orig = makeTransitItin('itin-t1', 1500, 7, 10, 20);
    const sig = getItineraryCorridorSignature(orig, gtfsMapV1);
    assert.equal(sig, 'transit:7:G29-G33');

    const refreshed = makeTransitItin('itin-t2-new-id', 1560, 7, 110, 220);
    const other = makeTransitItin('itin-other', 1200, 4, 10, 30);

    const kept = resolveStableItinerarySelection(
      [other, refreshed],
      orig.id,
      sig,
      getItinerarySummaryKey(orig, gtfsMapV1),
      gtfsMapV2
    );
    assert.equal(kept.didFallback, false);
    assert.equal(kept.notice, null);
    assert.equal(kept.selected?.id, 'itin-t2-new-id');

    const vanished = resolveStableItinerarySelection(
      [other],
      'itin-gone',
      'transit:99:X1-X2',
      'transit:99::0',
      gtfsMapV1
    );
    assert.equal(vanished.didFallback, true);
    assert.equal(vanished.selected?.id, 'itin-other');
    assert.ok(vanished.notice);
  });

  it('wires ADR-007 directly into mergeHydratedItinerariesWithSelection and suppresses fallback while hydrating', () => {
    const gtfsMap = new Map<number, string>([
      [10, 'G29'],
      [20, 'G33'],
      [30, 'L01'],
    ]);
    const picked = makeTransitItin('picked-v1', 1500, 7, 10, 20);
    const other = makeTransitItin('other-1', 1200, 4, 10, 30);
    const resnapped = makeTransitItin('picked-v2', 1620, 7, 10, 20);

    const kept = mergeHydratedItinerariesWithSelection(
      [other, picked],
      {},
      { 'picked-v1': resnapped },
      {
        intent: {
          prevId: picked.id,
          prevSignature: getItineraryCorridorSignature(picked, gtfsMap),
          prevSummaryKey: getItinerarySummaryKey(picked, gtfsMap),
        },
        stopNumToGtfsId: gtfsMap,
      }
    );
    assert.equal(kept.selection.didFallback, false);
    assert.equal(kept.selection.selected?.id, 'picked-v2');
    assert.equal(kept.itineraries.filter((i) => i.paretoTag === 'Fastest').length, 1);

    // During transient hydration, missing corridor does not surface a premature fallback notice
    const hydrating = mergeHydratedItinerariesWithSelection(
      [other],
      {},
      undefined,
      {
        intent: {
          prevId: 'gone',
          prevSignature: 'transit:99:Z1-Z2',
        },
        isHydrating: true,
        stopNumToGtfsId: gtfsMap,
      }
    );
    assert.equal(hydrating.selection.didFallback, false);
    assert.equal(hydrating.selection.notice, null);
  });

  it('filters approaching departures to catchable trips including midnight wraparound', () => {
    const trips = [
      { id: 'past', stationExpectedSec: 23 * 3600 + 50 * 60 }, // 23:50
      { id: 'edge-ok', stationExpectedSec: 23 * 3600 + 55 * 60 - 20 }, // 23:54:40 (-20s grace)
      { id: 'after-midnight', stationExpectedSec: 4 * 60 }, // 00:04
    ];
    const picked = selectCatchableApproachingTrips(trips, 23 * 3600 + 55 * 60);
    assert.equal(picked.current?.id, 'edge-ok');
    assert.equal(picked.next?.id, 'after-midnight');

    const shifted = selectCatchableApproachingTrips(trips, 23 * 3600 + 55 * 60, 1);
    assert.equal(shifted.current?.id, 'after-midnight');
    assert.equal(shifted.next, null);

    const none = selectCatchableApproachingTrips(trips, 6 * 3600);
    assert.equal(none.current, null);
    assert.equal(none.next, null);
  });

  it('holds remainingMin during the departure minute (ADR-008 seconds rule)', () => {
    const dep = 1_700_000_400; // exact minute boundary
    const arr = dep + 31 * 60; // 31 min itinerary

    // 50s into the departure minute: MUST still read 31 min, not 30 min
    assert.equal(computeHeldRemainingMinutes(arr, dep, dep + 50, 31), 31);
    assert.equal(getLiveRemainingMinutes(arr, dep, dep + 50, 31), 31);

    // 1 minute after departure minute begins: ticks down normally to 30 min
    assert.equal(computeHeldRemainingMinutes(arr, dep, dep + 60, 31), 30);

    // Seconds-since-midnight midnight wraparound check
    assert.equal(computeHeldRemainingMinutes(10 * 60, 23 * 3600 + 50 * 60, 23 * 3600 + 50 * 60 + 45, 20), 20);
    assert.equal(computeHeldRemainingMinutes(10 * 60, 23 * 3600 + 50 * 60, 23 * 3600 + 55 * 60, 20), 15);
  });
});
