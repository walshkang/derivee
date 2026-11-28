import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { planMultimodalRoutes } from '../../utils/multimodalRouting.ts';
import { buildStreetLegsGeoJSON } from '../../utils/transitOverlays.ts';
import type { StopItem, RoutingWorkerIncomingMessage } from '../../types/routing.ts';

describe('Multimodal Orchestration & MapLibre Street Overlays (Wave M-S1)', () => {
  const sampleStops: StopItem[] = [
    { id: 101, name: 'Bedford Av', lat: 40.7173, lon: -73.9569 },
    { id: 102, name: 'Greenpoint Av', lat: 40.7313, lon: -73.9544 },
    { id: 103, name: 'Vernon Blvd', lat: 40.7426, lon: -73.9535 },
    { id: 201, name: '14 St - Union Sq', lat: 40.7347, lon: -73.9899 },
  ];
  const stopsMap = new Map(sampleStops.map((s) => [s.id, s]));

  function createMockWorker(options?: { failFindStops?: boolean }) {
    const listeners = new Set<(ev: any) => void>();
    return {
      addEventListener(_type: string, fn: (ev: any) => void) {
        listeners.add(fn);
      },
      removeEventListener(_type: string, fn: (ev: any) => void) {
        listeners.delete(fn);
      },
      postMessage(msg: RoutingWorkerIncomingMessage) {
        queueMicrotask(() => {
          if (msg.type === 'FIND_STOPS') {
            if (options?.failFindStops) {
              listeners.forEach((fn) =>
                fn({ data: { type: 'STOPS_RESULT', stops: [], queryId: msg.queryId } })
              );
              return;
            }
            listeners.forEach((fn) =>
              fn({
                data: {
                  type: 'STOPS_RESULT',
                  queryId: msg.queryId,
                  stops: [
                    {
                      stop_id: Math.abs(msg.lat - 40.72) < 0.02 ? 101 : 201,
                      distance_meters: 280,
                      walk_duration_sec: 215,
                      latitude: msg.lat,
                      longitude: msg.lon,
                      flags: 0,
                      shade_percentage: 0,
                      pet_index_celsius: 0,
                    },
                  ],
                },
              })
            );
          } else if (msg.type === 'ROUTE') {
            listeners.forEach((fn) =>
              fn({
                data: {
                  type: 'RESULT',
                  profile: msg.profile,
                  queryId: msg.queryId,
                  segments: [
                    {
                      board_stop_id: msg.origin_stop_id,
                      exit_stop_id: msg.dest_stop_id,
                      trip_id: 77,
                      departure_time: msg.departure_timestamp + 120,
                      arrival_time: msg.departure_timestamp + 900,
                      route_id: 5,
                      transfer_distance_m: 0,
                      is_transfer: false,
                    },
                  ],
                },
              })
            );
          }
        });
      },
    };
  }

  it('plans coordinate-to-coordinate routes via WASM FIND_STOPS + RAPTOR and emits Phase 1 access/egress street legs', async () => {
    const result = await planMultimodalRoutes({
      worker: createMockWorker(),
      origin: { kind: 'gps', label: 'My Location', lat: 40.719, lng: -73.954 },
      destination: { kind: 'pin', label: 'Map Pin', lat: 40.7355, lng: -73.991 },
      departureTimestamp: 1700000000,
      stops: sampleStops,
      stopsMap,
    });

    assert.ok(result.originCandidates.length >= 1);
    assert.ok(result.destCandidates.length >= 1);
    const transit = result.itineraries.find((it) => it.segments.length > 0);
    assert.ok(transit, 'Expected multimodal transit itinerary');
    assert.ok(transit.accessLeg, 'Expected Phase 1 walk access leg');
    assert.ok(transit.egressLeg, 'Expected Phase 1 walk egress leg');
    assert.equal(transit.accessLeg.hydrationStatus, 'heuristic');
    assert.ok(transit.accessLeg.advisory === undefined || typeof transit.accessLeg.advisory === 'string');

    const geojson = buildStreetLegsGeoJSON([transit.accessLeg, transit.egressLeg]);
    assert.equal(geojson.features.length, 2);
    assert.equal(geojson.features[0].properties.hydrationStatus, 'heuristic');
  });

  it('does not generate a direct walk itinerary across car-only Lower Hudson River', async () => {
    const result = await planMultimodalRoutes({
      worker: createMockWorker({ failFindStops: true }),
      origin: { kind: 'pin', label: 'Hoboken', lat: 40.735, lng: -74.0292 },
      destination: { kind: 'pin', label: 'Penn Station', lat: 40.7506, lng: -73.9935 },
      departureTimestamp: 1700000000,
      stops: sampleStops,
      stopsMap,
    });

    const directWalk = result.itineraries.find((i) => i.directLeg);
    assert.equal(directWalk, undefined, 'Hudson tunnel direct walk must be suppressed');
  });
});
