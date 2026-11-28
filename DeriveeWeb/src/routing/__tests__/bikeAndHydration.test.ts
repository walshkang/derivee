import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildBikeCandidates } from '../bikeCandidates.ts';
import { mergeHydratedItineraries } from '../../hooks/useRouteHydration.ts';
import { getCacheKeyForStreetLeg } from '../streetRouting.ts';
import type { BikeDock, MultimodalItinerary } from '../../types/streetRouting.ts';
import type { StopItem, RoutingWorkerIncomingMessage } from '../../types/routing.ts';

describe('Citi Bike Candidates & Phase 2 Hydration Hysteresis (Wave M-S2)', () => {
  const stops: StopItem[] = [
    { id: 101, name: 'Bedford Av', lat: 40.7173, lon: -73.9569 },
    { id: 201, name: '14 St - Union Sq', lat: 40.7347, lon: -73.9899 },
    { id: 301, name: 'Grand Central - 42 St', lat: 40.7527, lon: -73.9772 },
  ];
  const stopsMap = new Map(stops.map((s) => [s.id, s]));

  const healthyDocks: BikeDock[] = [
    {
      id: 'dock-orig',
      name: 'N 7 St & Driggs Ave',
      lat: 40.7175,
      lng: -73.956,
      capacity: 30,
      bikesAvailable: 6,
      ebikesAvailable: 4,
      docksAvailable: 10,
      isRenting: true,
      isReturning: true,
    },
    {
      id: 'dock-dest',
      name: 'E 14 St & Union Sq',
      lat: 40.7345,
      lng: -73.9895,
      capacity: 30,
      bikesAvailable: 4,
      ebikesAvailable: 2,
      docksAvailable: 12,
      isRenting: true,
      isReturning: true,
    },
    {
      id: 'dock-empty',
      name: 'Empty Dock Next Door',
      lat: 40.7176,
      lng: -73.9561,
      capacity: 20,
      bikesAvailable: 0,
      ebikesAvailable: 0,
      docksAvailable: 10,
      isRenting: true,
      isReturning: true,
    },
  ];

  it('produces Classic & E-Bike direct candidates gated by live GBFS inventory and skips empty docks', async () => {
    const candidates = await buildBikeCandidates({
      origin: { kind: 'gps', label: 'Williamsburg', lat: 40.7178, lng: -73.9558 },
      destination: { kind: 'pin', label: 'Union Sq', lat: 40.7347, lng: -73.9898 },
      departureTimestamp: 1700000000,
      bikeDocks: healthyDocks,
      stops,
      stopsMap,
      destCandidates: [],
    });

    assert.ok(candidates.length >= 2, 'Expected both Classic and E-Bike direct candidates');
    const classic = candidates.find((c) => c.paretoTag === 'Citi Bike');
    const ebike = candidates.find((c) => c.paretoTag === 'E-Bike');
    assert.ok(classic?.directLeg && ebike?.directLeg);
    assert.equal(classic.directLeg.pickupDock?.id, 'dock-orig');
    assert.equal(classic.estimatedCostUsd, 0);
    assert.ok((ebike.estimatedCostUsd ?? 0) > 0);
    assert.ok(ebike.arrivalTime <= classic.arrivalTime);
  });

  it('produces Bike + Subway hybrid candidate via dock-to-hub pairing and WASM RAPTOR', async () => {
    const farDocks: BikeDock[] = [
      {
        id: 'dock-gp',
        name: 'Manhattan Ave & Freeman',
        lat: 40.735,
        lng: -73.954,
        capacity: 30,
        bikesAvailable: 5,
        ebikesAvailable: 2,
        docksAvailable: 12,
      },
      {
        id: 'dock-bedford-hub',
        name: 'Bedford Ave Hub Dock',
        lat: 40.7174,
        lng: -73.9568,
        capacity: 30,
        bikesAvailable: 4,
        ebikesAvailable: 1,
        docksAvailable: 15,
      },
    ];

    const listeners = new Set<(e: any) => void>();
    const mockWorker = {
      addEventListener: (_t: string, fn: (e: any) => void) => listeners.add(fn),
      removeEventListener: (_t: string, fn: (e: any) => void) => listeners.delete(fn),
      postMessage(msg: RoutingWorkerIncomingMessage) {
        if (msg.type === 'ROUTE') {
          queueMicrotask(() => {
            listeners.forEach((fn) =>
              fn({
                data: {
                  type: 'RESULT',
                  queryId: msg.queryId,
                  segments: [
                    {
                      board_stop_id: msg.origin_stop_id,
                      exit_stop_id: msg.dest_stop_id,
                      trip_id: 99,
                      departure_time: msg.departure_timestamp + 90,
                      arrival_time: msg.departure_timestamp + 720,
                      route_id: 4,
                      transfer_distance_m: 0,
                      is_transfer: false,
                    },
                  ],
                },
              })
            );
          });
        }
      },
    };

    const candidates = await buildBikeCandidates({
      origin: { kind: 'gps', label: 'Greenpoint', lat: 40.7352, lng: -73.9542 },
      destination: { kind: 'pin', label: 'Grand Central', lat: 40.7528, lng: -73.977 },
      departureTimestamp: 1700000000,
      bikeDocks: farDocks,
      stops,
      stopsMap,
      destCandidates: [{ stop_id: 301, distance_meters: 20, walk_duration_sec: 15 }],
      worker: mockWorker,
    });

    const hybrid = candidates.find((c) => c.segments.length > 0 && c.usesBikeShare);
    assert.ok(hybrid, 'Expected Bike + Subway hybrid itinerary');
    assert.equal(hybrid.accessLeg?.mode, 'bike');
    assert.equal(hybrid.segments[0].board_stop_id, 101);
  });

  it('applies 90-second hysteresis so minor street-snap jitter does not reorder Pareto cards', () => {
    const t0 = 1700000000;
    const makeWalkItin = (id: string, arrDeltaSec: number, lat: number): MultimodalItinerary => ({
      id,
      profile: 'fastest',
      profiles: ['fastest'],
      segments: [],
      directLeg: {
        id: `leg-${id}`,
        kind: 'direct',
        mode: 'walk',
        fromName: 'A',
        toName: 'B',
        fromCoord: { lat, lng: -73.98 },
        toCoord: { lat: 40.75, lng: -73.98 },
        departureTime: t0,
        arrivalTime: t0 + arrDeltaSec,
        durationSeconds: arrDeltaSec,
        distanceMeters: 500,
        coordinates: [
          [-73.98, lat],
          [-73.98, 40.75],
        ],
        steps: [],
        hydrationStatus: 'heuristic',
        streetProvider: 'fallback_grid',
      },
      departureTime: t0,
      arrivalTime: t0 + arrDeltaSec,
      durationSeconds: arrDeltaSec,
      durationMinutes: Math.round(arrDeltaSec / 60),
      transferCount: 0,
      isDeduped: false,
      totalWalkMinutes: Math.round(arrDeltaSec / 60),
      totalBikeMinutes: 0,
      usesBikeShare: false,
      hydrationState: 'heuristic',
    });

    const first = makeWalkItin('first', 600, 40.745);
    const second = makeWalkItin('second', 640, 40.744);
    const key1 = getCacheKeyForStreetLeg(first.directLeg!);

    // First itinerary ends up 30s slower than second after snapping (670s vs 640s -> diff 30s <= 90s): order MUST remain stable!
    const merged = mergeHydratedItineraries([first, second], {
      [key1]: {
        key: key1,
        status: 'ok',
        provider: 'stadia_valhalla',
        distanceMeters: 540,
        durationSec: 670,
        coordinates: first.directLeg!.coordinates,
        steps: [],
      },
    });

    assert.equal(merged[0].id, 'first');
    assert.equal(merged[0].hydrationState, 'snapped');
  });
});
