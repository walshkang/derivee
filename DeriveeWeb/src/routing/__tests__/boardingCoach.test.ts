import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeItineraryCoaching,
  findBestStreetExitForStop,
  getConsistZonesForRoute,
  inferCarZoneByGeometry,
  isPlaceholderExitLabel,
} from '../boardingCoach.ts';
import { getCityTransitConfig } from '../cityTransitConfig.ts';
import type { RoutePatternEntry, RoutingSegment, StopItem } from '../../types/routing.ts';

describe('NYC Car Boarding & Optimal Exit Coach (Wave M-S4)', () => {
  const stops: StopItem[] = [
    { id: 1, name: 'South Ferry', lat: 40.7021, lon: -74.0137 },
    { id: 2, name: 'Times Sq - 42 St', lat: 40.7559, lon: -73.9871 },
    { id: 3, name: 'Grand Central - 42 St', lat: 40.7527, lon: -73.9772 },
    { id: 4, name: 'Bedford Av', lat: 40.7173, lon: -73.9569 },
    { id: 5, name: '14 St - Union Sq', lat: 40.7347, lon: -73.9899 },
  ];
  const stopsMap = new Map(stops.map((s) => [s.id, s]));
  const patterns: RoutePatternEntry[] = [
    { route_id: '1', direction_id: 0, headsign: 'Van Cortlandt Park' },
    { route_id: '7', direction_id: 0, headsign: 'Flushing - Main St' },
    { route_id: '4', direction_id: 0, headsign: 'Crown Hts' },
    { route_id: 'L', direction_id: 0, headsign: 'Canarsie' },
    { route_id: 'B62', direction_id: 0, headsign: 'LIC' },
  ];

  it('recommends Rear cars & 41st St escalators for 1 -> 7 transfer at Times Sq', () => {
    const segs: RoutingSegment[] = [
      {
        board_stop_id: 1,
        exit_stop_id: 2,
        trip_id: 10,
        departure_time: 1000,
        arrival_time: 1600,
        route_id: 0, // '1'
        transfer_distance_m: 0,
        is_transfer: false,
      },
      {
        board_stop_id: 2,
        exit_stop_id: 3,
        trip_id: 20,
        departure_time: 1700,
        arrival_time: 1880,
        route_id: 1, // '7'
        transfer_distance_m: 0,
        is_transfer: false,
      },
    ];

    const res = computeItineraryCoaching({
      segments: segs,
      stopsMap,
      patternsMap: patterns,
      destinationCoord: { lat: 40.7515, lng: -73.9765 },
    });

    assert.equal(res.byLegIndex[0].carZone, 'rear');
    assert.equal(res.byLegIndex[0].carRange, 'Cars 8–10');
    assert.equal(res.byLegIndex[0].transferKind, 'escalator');
    assert.match(res.byLegIndex[0].transferNote ?? '', /41st St escalators/);
    assert.equal(res.byLegIndex[1].carRange.includes('Cars '), true);
    assert.ok(res.byLegIndex[1].bestExitLabel?.includes('42 St'));
    assert.ok(res.headline?.includes('Board rear cars'));
    assert.ok(!/route_id|trip_id|#/.test(res.headline ?? ''));
  });

  it('picks geometrically optimal street exit at Union Sq & infers approach car zone cleanly', () => {
    const westSideExit = findBestStreetExitForStop('14 St - Union Sq', {
      lat: 40.734,
      lng: -73.9912,
    });
    const eastSideExit = findBestStreetExitForStop('14 St - Union Sq', {
      lat: 40.734,
      lng: -73.9885,
    });
    assert.equal(westSideExit?.label, '14 St & Broadway');
    assert.equal(eastSideExit?.label, '14 St & Park Ave S');

    // Train moving north; exit lies south behind train -> Rear cars
    const zoneBehind = inferCarZoneByGeometry(
      { lat: 40.72, lng: -73.99 },
      { lat: 40.7347, lng: -73.9899 },
      { lat: 40.733, lng: -73.99 }
    );
    assert.equal(zoneBehind, 'rear');

    // Exit lies north ahead of train nose -> Front cars
    const zoneAhead = inferCarZoneByGeometry(
      { lat: 40.72, lng: -73.99 },
      { lat: 40.7347, lng: -73.9899 },
      { lat: 40.7365, lng: -73.9895 }
    );
    assert.equal(zoneAhead, 'front');
  });

  it('uses per-line consist lengths behind CityTransitConfig with clean non-NYC fallback', () => {
    const nyc = getCityTransitConfig('nyc');
    assert.deepEqual(
      getConsistZonesForRoute('G', nyc).map((z) => z.cars),
      ['1–2', '3', '4–5']
    );
    assert.deepEqual(
      getConsistZonesForRoute('7', nyc).map((z) => z.cars),
      ['1–3', '4–8', '9–11']
    );
    assert.deepEqual(
      getConsistZonesForRoute('L', nyc).map((z) => z.cars),
      ['1–2', '3–6', '7–8']
    );
    assert.deepEqual(
      getConsistZonesForRoute('S', nyc).map((z) => z.cars),
      ['1', '2–3', '4']
    );
    assert.deepEqual(
      getConsistZonesForRoute('1', nyc).map((z) => z.cars),
      ['1–3', '4–7', '8–10']
    );

    const boston = getCityTransitConfig('bos');
    assert.equal(boston.cityId, 'default');
    assert.deepEqual(
      getConsistZonesForRoute('G', boston).map((z) => z.cars),
      ['front', 'middle', 'rear']
    );
  });

  it('filters placeholder exit labels and restricts car-zone coaching to rail legs', () => {
    assert.equal(isPlaceholderExitLabel('Main Entrance'), true);
    assert.equal(isPlaceholderExitLabel('Secondary Entrance'), true);
    assert.equal(isPlaceholderExitLabel('Alt Entrance'), true);
    assert.equal(isPlaceholderExitLabel('Alternate Entrance'), true);
    assert.equal(isPlaceholderExitLabel('14 St & Broadway'), false);

    const busStopsMap = new Map<number, StopItem>([
      [100, { id: 100, name: 'Bedford Ave & N 7 St', lat: 40.717, lon: -73.957, t: 'b' }],
      [101, { id: 101, name: 'Nassau Ave', lat: 40.724, lon: -73.951, t: 'b' }],
    ]);
    const busRes = computeItineraryCoaching({
      segments: [
        {
          board_stop_id: 100,
          exit_stop_id: 101,
          trip_id: 50,
          departure_time: 1000,
          arrival_time: 1400,
          route_id: 4, // B62
          transfer_distance_m: 0,
          is_transfer: false,
        },
      ],
      stopsMap: busStopsMap,
      patternsMap: patterns,
    });
    assert.deepEqual(busRes.byLegIndex, {});
    assert.equal(busRes.headline, null);

    // Route-code fallback even when stop.t is absent
    const busRouteOnly = computeItineraryCoaching({
      segments: [
        {
          board_stop_id: 4,
          exit_stop_id: 5,
          trip_id: 51,
          departure_time: 1000,
          arrival_time: 1400,
          route_id: 4, // B62
          transfer_distance_m: 0,
          is_transfer: false,
        },
      ],
      stopsMap,
      patternsMap: patterns,
    });
    assert.deepEqual(busRouteOnly.byLegIndex, {});
  });
});
