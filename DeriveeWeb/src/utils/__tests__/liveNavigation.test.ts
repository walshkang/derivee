import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildLiveNavigationLegs,
  computeLegWaitMinutes,
  computeNextLiveStep,
  computePrevLiveStep,
  formatTurnDistance,
} from '../liveNavigation.ts';
import { getDisambiguatedStopName } from '../stopIdentity.ts';
import { formatCompactHeadsign, getRouteAxisKind } from '../../routing/cityTransitConfig.ts';
import type { MultimodalItinerary } from '../../types/streetRouting.ts';
import type { StopItem, RouteItem } from '../../types/routing.ts';

describe('liveNavigation leg projection and stepping', () => {
  const stopsMap = new Map<number, StopItem>([
    [1, { id: 1, name: 'Times Sq-42 St', lat: 40.7559, lon: -73.9871 }],
    [2, { id: 2, name: '14 St-Union Sq', lat: 40.7359, lon: -73.9906 }],
  ]);
  const routesMap = new Map<string, RouteItem>([
    ['Q', { shortName: 'Q', color: '#FCCC0A', textColor: '#000000' }],
  ]);

  const sampleItinerary: MultimodalItinerary = {
    id: 'itin-1',
    profile: 'fastest',
    profiles: ['fastest'],
    isDeduped: false,
    departureTime: 36000,
    arrivalTime: 37200,
    durationSeconds: 1200,
    durationMinutes: 20,
    transferCount: 0,
    totalWalkMinutes: 6,
    totalBikeMinutes: 0,
    usesBikeShare: false,
    hydrationState: 'snapped',
    segments: [
      {
        board_stop_id: 1,
        exit_stop_id: 2,
        trip_id: 10,
        departure_time: 36300,
        arrival_time: 36900,
        route_id: 0,
        transfer_distance_m: 0,
        is_transfer: false,
      },
    ],
    accessLeg: {
      id: 'walk-access',
      kind: 'access',
      mode: 'walk',
      fromName: 'My Location',
      toName: 'Times Sq-42 St',
      fromCoord: { lat: 40.755, lng: -73.986 },
      toCoord: { lat: 40.7559, lng: -73.9871 },
      departureTime: 36000,
      arrivalTime: 36240,
      durationSeconds: 240,
      distanceMeters: 280,
      coordinates: [],
      steps: [
        { instruction: 'Head south on Broadway', distanceMeters: 180, durationSec: 150, coordinate: [-73.986, 40.755] },
        { instruction: 'Enter Times Sq subway stairs', distanceMeters: 100, durationSec: 90, coordinate: [-73.9871, 40.7559] },
      ],
      hydrationStatus: 'snapped',
      streetProvider: 'fallback_grid',
    },
    egressLeg: {
      id: 'walk-egress',
      kind: 'egress',
      mode: 'walk',
      fromName: '14 St-Union Sq',
      toName: 'Union Square Park',
      fromCoord: { lat: 40.7359, lng: -73.9906 },
      toCoord: { lat: 40.7362, lng: -73.99 },
      departureTime: 36900,
      arrivalTime: 37200,
      durationSeconds: 180,
      distanceMeters: 190,
      coordinates: [],
      steps: [
        { instruction: 'Exit at 14th St north plaza', distanceMeters: 190, durationSec: 180, coordinate: [-73.99, 40.7362] },
      ],
      hydrationStatus: 'snapped',
      streetProvider: 'fallback_grid',
    },
    boardingCoachByLegIndex: {
      0: {
        legIndex: 0,
        carZone: 'front',
        carLabel: 'Front Cars (1–3)',
        carRange: 'Cars 1–3 of 10',
        bestExitLabel: '14 St & Broadway stairs',
      },
    },
  };

  it('builds chronological access -> transit -> egress legs preserving boarding coach', () => {
    const legs = buildLiveNavigationLegs(sampleItinerary, stopsMap, routesMap);
    assert.equal(legs.length, 3);
    assert.equal(legs[0].kind, 'street');
    assert.equal(legs[0].steps.length, 2);
    assert.equal(legs[1].kind, 'transit');
    assert.equal(legs[1].fromName, 'Times Sq-42 St');
    assert.equal(legs[1].toName, '14 St-Union Sq');
    assert.equal(legs[1].boardingCoach?.carLabel, 'Front Cars (1–3)');
    assert.equal(legs[2].kind, 'street');
    assert.equal(legs[2].toName, 'Union Square Park');
  });

  it('steps forward and backward cleanly across maneuvers and legs', () => {
    const legs = buildLiveNavigationLegs(sampleItinerary, stopsMap, routesMap);
    let cursor = { legIndex: 0, stepIndex: 0 };
    cursor = computeNextLiveStep(legs, cursor.legIndex, cursor.stepIndex);
    assert.deepEqual(cursor, { legIndex: 0, stepIndex: 1 });
    cursor = computeNextLiveStep(legs, cursor.legIndex, cursor.stepIndex);
    assert.deepEqual(cursor, { legIndex: 1, stepIndex: 0 });
    cursor = computeNextLiveStep(legs, cursor.legIndex, cursor.stepIndex);
    assert.deepEqual(cursor, { legIndex: 2, stepIndex: 0 });
    // Clamp at end
    cursor = computeNextLiveStep(legs, cursor.legIndex, cursor.stepIndex);
    assert.deepEqual(cursor, { legIndex: 2, stepIndex: 0 });

    // Reverse back into transit leg then access leg last maneuver
    cursor = computePrevLiveStep(legs, cursor.legIndex, cursor.stepIndex);
    assert.deepEqual(cursor, { legIndex: 1, stepIndex: 0 });
    cursor = computePrevLiveStep(legs, cursor.legIndex, cursor.stepIndex);
    assert.deepEqual(cursor, { legIndex: 0, stepIndex: 1 });
  });

  it('formats short and mile distances nicely', () => {
    assert.equal(formatTurnDistance(250), '250 m');
    assert.equal(formatTurnDistance(1610), '1.0 mi');
    assert.equal(formatTurnDistance(0), '—');
  });

  it('computes +Xm wait pills between consecutive Live Go legs including midnight wrap', () => {
    assert.equal(
      computeLegWaitMinutes({ arrivalTime: 36240 }, { departureTime: 36480 }),
      4
    );
    assert.equal(
      computeLegWaitMinutes({ arrivalTime: 36240 }, { departureTime: 36255 }),
      null
    );
    assert.equal(
      computeLegWaitMinutes(
        { arrivalTime: 23 * 3600 + 58 * 60 },
        { departureTime: 3 * 60 }
      ),
      5
    );
  });

  it('disambiguates duplicate station names and compacts headsigns/axes behind CityTransitConfig (26fb887 delta)', () => {
    const canalStops = [
      { id: 1, name: 'Canal St', gtfs_id: 'Q01' },
      { id: 2, name: 'Canal St', gtfs_id: '135' },
      { id: 3, name: 'Canal St', gtfs_id: 'A34' },
      { id: 4, name: 'Bedford Av', gtfs_id: 'L08' },
    ];
    const routesByStop = new Map<string, string[]>([
      ['Q01', ['J', 'Z', 'N', 'Q', 'R', 'W', '6', '6X']],
      ['135', ['1']],
      ['A34', ['A', 'C', 'E']],
      ['L08', ['L']],
    ]);

    assert.equal(
      getDisambiguatedStopName(canalStops[0], canalStops, routesByStop),
      'Canal St (J/Z/N/Q/R/W/6)'
    );
    assert.equal(
      getDisambiguatedStopName(canalStops[1], canalStops, routesByStop),
      'Canal St (1)'
    );
    assert.equal(
      getDisambiguatedStopName(canalStops[3], canalStops, routesByStop),
      'Bedford Av'
    );
    assert.equal(
      getDisambiguatedStopName({ id: 9, name: 'Canal St (1)' }, canalStops, routesByStop),
      'Canal St (1)'
    );

    assert.equal(getRouteAxisKind('N', 'nyc'), 'ns');
    assert.equal(getRouteAxisKind('6', 'nyc'), 'ns');
    assert.equal(getRouteAxisKind('7', 'nyc'), 'ew');
    assert.equal(getRouteAxisKind('N', 'bos'), null);

    assert.equal(formatCompactHeadsign('Jamaica Center–Parsons/Archer', 'nyc'), 'Jamaica Ctr');
    assert.equal(formatCompactHeadsign('Coney Island–Stillwell Ave (Nonstop)', 'nyc'), 'Coney Island');
    assert.equal(
      formatCompactHeadsign('Jamaica Center–Parsons/Archer', 'bos'),
      'Jamaica Center–Parsons/Archer'
    );
  });
});
