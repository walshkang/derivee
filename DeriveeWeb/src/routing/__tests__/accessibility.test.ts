import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeStationAccessibilityReport,
  findOutagesForItinerary,
  normalizeStationKey,
  parseMtaEquipmentOutages,
} from '../accessibility.ts';
import { computeOfflineStreetLeg } from '../streetRouting.ts';
import type { RoutingSegment, StopItem } from '../../types/routing.ts';

describe('MTA Elevator Outages & Step-Free Street Routing', () => {
  const stops: StopItem[] = [
    { id: 10, name: 'Times Sq - 42 St', lat: 40.7559, lon: -73.9871 },
    { id: 20, name: '14 St - Union Sq', lat: 40.7347, lon: -73.9899 },
    { id: 30, name: 'Atlantic Av - Barclays Ctr', lat: 40.6844, lon: -73.9788 },
  ];
  const stopsMap = new Map(stops.map((s) => [s.id, s]));

  it('normalizes MTA ENE station names to match stops.json stops and filters inactive/non-active items', () => {
    assert.equal(normalizeStationKey('Atlantic Av-Barclays Ctr'), 'atlantic ave barclays center');
    const outages = parseMtaEquipmentOutages(
      [
        {
          equipment: 'EL234',
          station: 'Times Sq-42 St',
          borough: 'MN',
          equipmenttype: 'EL',
          serving: 'Mezzanine to downtown 1/2/3 platform',
          reason: 'Capital Replacement',
          estimatedreturntoservice: '05/01/2027',
          isactive: 'Y',
        },
        {
          equipment: 'EL999',
          station: 'Atlantic Av-Barclays Ctr',
          borough: 'BK',
          equipmenttype: 'EL',
          serving: 'Street to mezzanine',
          reason: 'Repair',
          isactive: 'N',
        },
        {
          equipment: 'ES101',
          station: '14 St-Union Sq',
          borough: 'MN',
          equipmenttype: 'ES',
          serving: 'Upper mezzanine',
          reason: 'Maintenance',
          isactive: 'Y',
        },
      ],
      stops
    );

    assert.equal(outages.length, 2);
    assert.deepEqual(outages[0].matchedStopIds, [10]);
    assert.deepEqual(outages[1].matchedStopIds, [20]);

    const segs: RoutingSegment[] = [
      {
        board_stop_id: 10,
        exit_stop_id: 20,
        trip_id: 1,
        departure_time: 1000,
        arrival_time: 1400,
        route_id: 1,
        transfer_distance_m: 0,
        is_transfer: false,
      },
    ];
    const elevatorOnly = findOutagesForItinerary(segs, stopsMap, outages, {
      includeEscalators: false,
    });
    assert.equal(elevatorOnly.length, 1);
    assert.equal(elevatorOnly[0].equipmentId, 'EL234');
  });

  it('avoids RFK staircase bridge when avoidStairs=true by routing via step-free Ward Island footbridge', () => {
    const eastHarlem = { lat: 40.7955, lng: -73.9375 };
    const astoriaNorth = { lat: 40.7795, lng: -73.9225 };

    const normal = computeOfflineStreetLeg({
      key: 'walk:rfk-normal',
      mode: 'walk',
      from: eastHarlem,
      to: astoriaNorth,
      timeMinutes: 12 * 60,
    });
    const stepFree = computeOfflineStreetLeg({
      key: 'walk:rfk-nostairs',
      mode: 'walk',
      from: eastHarlem,
      to: astoriaNorth,
      avoidStairs: true,
      timeMinutes: 12 * 60,
    });

    assert.equal(normal.status, 'fallback');
    assert.equal(stepFree.status, 'fallback');
    assert.ok(!stepFree.advisory?.includes('staircase'));
  });

  it('summarizes station accessibility status across outage and ADA states', () => {
    const outages = parseMtaEquipmentOutages(
      [
        {
          equipment: 'EL234',
          station: 'Times Sq-42 St',
          borough: 'MN',
          equipmenttype: 'EL',
          serving: 'Mezzanine to platform',
          reason: 'Repair',
          isactive: 'Y',
        },
        {
          equipment: 'ES101',
          station: '14 St-Union Sq',
          borough: 'MN',
          equipmenttype: 'ES',
          serving: 'Upper mezzanine',
          reason: 'Maintenance',
          isactive: 'Y',
        },
      ],
      stops
    );

    const elReport = computeStationAccessibilityReport(10, 'Times Sq - 42 St', outages);
    assert.equal(elReport.status, 'elevator_outage');
    assert.match(elReport.headline, /1 ADA elevator outage/);

    const esReport = computeStationAccessibilityReport(20, '14 St - Union Sq', outages);
    assert.equal(esReport.status, 'escalator_outage');
    assert.match(esReport.headline, /1 escalator outage/);

    const okReport = computeStationAccessibilityReport(30, 'Atlantic Av - Barclays Ctr', outages, {
      isAdaStation: true,
    });
    assert.equal(okReport.status, 'step_free_ok');

    const stairsReport = computeStationAccessibilityReport(30, 'Atlantic Av - Barclays Ctr', outages, {
      isAdaStation: false,
    });
    assert.equal(stairsReport.status, 'no_elevator');
  });
});
