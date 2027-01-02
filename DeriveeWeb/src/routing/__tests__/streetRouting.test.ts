import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeOfflineStreetLeg,
  estimateCitiBikeCostUsd,
  estimateStreetDistanceMeters,
  evaluateDockGate,
  getCacheKeyForStreetLeg,
  getCityBridgePortals,
  getCityWaterBarriers,
  isInManhattanGrid,
  makeStreetLegCacheKey,
  reconcileStreetLegsWithItinerary,
  segmentsCrossBarrier,
  streetDurationSeconds,
} from '../streetRouting.ts';
import { isValidCoordForCity } from '../cityTransitConfig.ts';
import type { BikeDock, MultimodalItinerary } from '../../types/streetRouting.ts';

describe('Offline NYC Street Routing Core (Wave M-S1)', () => {
  it('blocks crow-flies Newtown Creek transfer (Greenpoint <-> LIC) and routes via Pulaski Bridge', () => {
    const greenpointG = { lat: 40.731352, lng: -73.954449 };
    const vernonJackson7 = { lat: 40.742626, lng: -73.953581 };

    const barrier = segmentsCrossBarrier(greenpointG, vernonJackson7);
    assert.equal(barrier.blocked, true);
    assert.equal(barrier.barrier, 'newtown_creek');

    const walk = computeOfflineStreetLeg({
      key: makeStreetLegCacheKey({
        mode: 'walk',
        from: greenpointG,
        to: vernonJackson7,
      }),
      mode: 'walk',
      from: greenpointG,
      to: vernonJackson7,
      timeMinutes: 12 * 60,
    });

    assert.equal(walk.status, 'fallback');
    assert.ok(
      walk.distanceMeters >= 1500 && walk.distanceMeters <= 2600,
      `Expected Pulaski Bridge walk ~1800-2200m, got ${walk.distanceMeters}m`
    );
    assert.ok(
      walk.steps.some((s) => s.instruction.includes('Pulaski Bridge')) ||
        walk.advisory?.includes('Pulaski Bridge'),
      'Expected Pulaski Bridge crossing in steps or advisory'
    );
  });

  it('routes East River (Bedford Ave <-> 1 Ave) via Williamsburg Bridge with separate walk vs bike paths', () => {
    const bedfordL = { lat: 40.717304, lng: -73.956872 };
    const firstAveL = { lat: 40.730953, lng: -73.981628 };

    const barrier = segmentsCrossBarrier(bedfordL, firstAveL);
    assert.equal(barrier.blocked, true);
    assert.equal(barrier.barrier, 'east_river');

    const walk = computeOfflineStreetLeg({
      key: 'walk:wburg',
      mode: 'walk',
      from: bedfordL,
      to: firstAveL,
      timeMinutes: 12 * 60,
    });
    const bike = computeOfflineStreetLeg({
      key: 'bike:wburg',
      mode: 'bike',
      from: bedfordL,
      to: firstAveL,
      timeMinutes: 12 * 60,
    });

    assert.ok(
      walk.distanceMeters >= 4200,
      `Expected Williamsburg Bridge walk >= 4200m, got ${walk.distanceMeters}m`
    );
    assert.ok(walk.advisory?.includes('South Pedestrian Path'));
    assert.ok(bike.advisory?.includes('North Bike Path'));
    assert.notDeepEqual(walk.coordinates, bike.coordinates);
  });

  it('models Manhattan 29-degree rotated L1 street grid accurately', () => {
    const tsq = { lat: 40.7559, lng: -73.9871 };
    const gct = { lat: 40.7527, lng: -73.9772 };
    const unionSq = { lat: 40.7347, lng: -73.9899 };
    const hudsonYards = { lat: 40.7559, lng: -74.0019 };

    assert.equal(isInManhattanGrid(tsq), true);
    assert.equal(isInManhattanGrid(gct), true);

    const midtownCrosstown = estimateStreetDistanceMeters(tsq, gct);
    assert.ok(
      midtownCrosstown >= 820 && midtownCrosstown <= 1120,
      `Expected Times Sq <-> Grand Central ~850-1050m, got ${midtownCrosstown}m`
    );

    const diagonal = estimateStreetDistanceMeters(unionSq, hudsonYards);
    assert.ok(
      diagonal >= 2800 && diagonal <= 3800,
      `Expected Union Sq <-> Hudson Yards ~3200-3600m, got ${diagonal}m`
    );
  });

  it('enforces Central Park bike-legal 72nd St Drive & 1 AM-6 AM sunken transverse curfew', () => {
    const westSide = { lat: 40.7817, lng: -73.9722 };
    const eastSide = { lat: 40.7736, lng: -73.9593 };

    const ebike = computeOfflineStreetLeg({
      key: 'ebike:cp',
      mode: 'ebike',
      from: westSide,
      to: eastSide,
      timeMinutes: 14 * 60,
    });
    assert.equal(ebike.status, 'fallback');
    assert.ok(
      ebike.advisory?.includes('72nd St Terrace Drive'),
      `Expected 72nd St Terrace Drive advisory, got ${ebike.advisory}`
    );
    assert.ok(ebike.advisory?.includes('counterclockwise'));

    const lateNightWalk = computeOfflineStreetLeg({
      key: 'walk:cp-curfew',
      mode: 'walk',
      from: westSide,
      to: eastSide,
      timeMinutes: 2 * 60 + 30,
    });
    assert.equal(lateNightWalk.status, 'fallback');
    assert.ok(
      lateNightWalk.advisory?.includes('Transverse') &&
        lateNightWalk.advisory?.includes('1 AM–6 AM'),
      `Expected sunken transverse curfew advisory, got ${lateNightWalk.advisory}`
    );
  });

  it('hard-blocks car-only Trans-Hudson tunnels while routing GWB via separate walk/bike decks', () => {
    const hoboken = { lat: 40.735, lng: -74.0292 };
    const penn = { lat: 40.7506, lng: -73.9935 };

    const hobokenWalk = computeOfflineStreetLeg({
      key: 'walk:hudson-block',
      mode: 'walk',
      from: hoboken,
      to: penn,
    });
    const hobokenBike = computeOfflineStreetLeg({
      key: 'bike:hudson-block',
      mode: 'bike',
      from: hoboken,
      to: penn,
    });
    assert.equal(hobokenWalk.status, 'no_path');
    assert.equal(hobokenBike.status, 'no_path');

    const fortLee = { lat: 40.8509, lng: -73.9701 };
    const washHeights = { lat: 40.8474, lng: -73.9397 };
    const gwbWalk = computeOfflineStreetLeg({
      key: 'walk:gwb',
      mode: 'walk',
      from: fortLee,
      to: washHeights,
    });
    const gwbBike = computeOfflineStreetLeg({
      key: 'bike:gwb',
      mode: 'bike',
      from: fortLee,
      to: washHeights,
    });

    assert.equal(gwbWalk.status, 'fallback');
    assert.equal(gwbBike.status, 'fallback');
    assert.ok(gwbWalk.advisory?.includes('South Sidewalk'));
    assert.ok(gwbBike.advisory?.includes('North Shared-Use Path'));
    assert.notDeepEqual(gwbWalk.coordinates, gwbBike.coordinates);
  });

  it('enforces Citi Bike speed hierarchy, 2025-2026 cost curve, and GBFS dock gating', () => {
    assert.equal(estimateCitiBikeCostUsd('classic', 25), 0);
    assert.equal(estimateCitiBikeCostUsd('ebike', 10), 2.4);
    assert.equal(estimateCitiBikeCostUsd('ebike', 30), 4.8);

    const ebikeSec = streetDurationSeconds(3000, 'ebike');
    const classicSec = streetDurationSeconds(3000, 'bike');
    const walkSec = streetDurationSeconds(3000, 'walk');
    assert.ok(ebikeSec < classicSec && classicSec < walkSec);

    const emptyPickup: BikeDock = {
      id: 'd1',
      name: 'Empty Dock',
      lat: 40.72,
      lng: -73.95,
      capacity: 20,
      bikesAvailable: 0,
      ebikesAvailable: 0,
      docksAvailable: 12,
    };
    const healthyDrop: BikeDock = {
      id: 'd2',
      name: 'Healthy Drop',
      lat: 40.73,
      lng: -73.98,
      capacity: 20,
      bikesAvailable: 5,
      ebikesAvailable: 4,
      docksAvailable: 8,
    };
    const healthyPick: BikeDock = { ...healthyDrop, id: 'd3' };

    assert.equal(evaluateDockGate(emptyPickup, healthyDrop).feasible, false);
    assert.equal(evaluateDockGate(healthyPick, healthyDrop).gateScore, 1);
  });

  it('reconciles ETA Re-Snap shifts when street walk misses planned train and prunes no_path itineraries', () => {
    const t0 = 1_700_000_000;
    const accessLeg = {
      id: 'acc-1',
      kind: 'access' as const,
      mode: 'walk' as const,
      fromName: 'McCarren Park',
      toName: 'Bedford Ave',
      fromCoord: { lat: 40.7205, lng: -73.9515 },
      toCoord: { lat: 40.7173, lng: -73.9569 },
      toSnapId: '101',
      departureTime: t0,
      arrivalTime: t0 + 180,
      durationSeconds: 180,
      distanceMeters: 240,
      coordinates: [
        [-73.9515, 40.7205] as [number, number],
        [-73.9569, 40.7173] as [number, number],
      ],
      steps: [],
      hydrationStatus: 'heuristic' as const,
      streetProvider: 'fallback_grid' as const,
    };

    const sample: MultimodalItinerary = {
      id: 'it-1',
      profile: 'fastest',
      profiles: ['fastest'],
      paretoTag: 'Fastest',
      accessLeg,
      segments: [
        {
          board_stop_id: 101,
          exit_stop_id: 105,
          trip_id: 500,
          departure_time: t0 + 240,
          arrival_time: t0 + 900,
          route_id: 12,
          transfer_distance_m: 0,
          is_transfer: false,
        },
      ],
      departureTime: t0,
      arrivalTime: t0 + 900,
      durationSeconds: 900,
      durationMinutes: 15,
      transferCount: 0,
      isDeduped: false,
      totalWalkMinutes: 3,
      totalBikeMinutes: 0,
      usesBikeShare: false,
      hydrationState: 'heuristic',
    };

    const walkKey = getCacheKeyForStreetLeg(accessLeg);
    // Slower walk (12 min = 720s) arrives AFTER t0+240 -> must trigger missedFirstTransitBoard + resnap
    const res = reconcileStreetLegsWithItinerary(
      sample,
      {
        [walkKey]: {
          key: walkKey,
          status: 'ok',
          provider: 'stadia_valhalla',
          distanceMeters: 950,
          durationSec: 720,
          coordinates: accessLeg.coordinates,
          steps: [],
        },
      },
      {
        routeLabelResolver: () => 'L',
        resnapTransitLeg: ({ requiredReadyTimestamp }) => ({
          departureTime: requiredReadyTimestamp + 120,
          arrivalTime: requiredReadyTimestamp + 120 + 660,
        }),
      }
    );

    assert.equal(res.missedFirstTransitBoard, true);
    assert.ok(res.itinerary);
    assert.equal(res.itinerary.hydrationState, 'snapped');
    assert.ok(res.itinerary.segments[0].departure_time > t0 + 240);
    assert.ok(res.itinerary.resnappedNote?.includes('L'));

    // no_path must prune
    const pruned = reconcileStreetLegsWithItinerary(sample, {
      [walkKey]: {
        key: walkKey,
        status: 'no_path',
        provider: 'stadia_valhalla',
        distanceMeters: 0,
        durationSec: 0,
        coordinates: [],
        steps: [],
      },
    });
    assert.equal(pruned.itinerary, null);
  });

  it('blocks lower-harbor East/Hudson River crossings and skips NYC barriers for non-NYC cities', () => {
    const redHook = { lat: 40.668, lng: -74.006 };
    const bayonneEast = { lat: 40.668, lng: -74.035 };

    // Lower-harbor mouth (40.660..40.675) added from Vneon 3-way merge
    const harborCross = segmentsCrossBarrier(bayonneEast, redHook, 'nyc');
    assert.equal(harborCross.blocked, true);

    const harborLeg = computeOfflineStreetLeg({
      key: 'walk:lower-harbor',
      mode: 'walk',
      from: bayonneEast,
      to: redHook,
    });
    assert.equal(harborLeg.status, 'no_path');

    // Non-NYC cities do not inherit NYC river barriers or bridge portals
    const nonNyc = segmentsCrossBarrier(bayonneEast, redHook, 'bos');
    assert.equal(nonNyc.blocked, false);
    assert.equal(getCityBridgePortals('bos').length, 0);
    assert.equal(Object.keys(getCityWaterBarriers('bos')).length, 0);
    assert.ok(getCityBridgePortals('nyc').length >= 15);
    assert.equal(isValidCoordForCity(40.75, -73.98, 'nyc'), true);
    assert.equal(isValidCoordForCity(37.77, -122.4, 'nyc'), false);
    assert.equal(isValidCoordForCity(42.36, -71.06, 'bos'), true);
  });
});
