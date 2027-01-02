import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildParallelTrunkSegments,
  canonicalizeCorridorChains,
  segmentRightNormal,
  type CorridorRouteInput,
  type StopCoord,
} from '../parallelCorridors.ts';
import {
  applyHeroBunchingHysteresis,
  BUNCH_RESTORE_PX,
  BUNCH_SUPPRESS_PX,
  type CullableVehicle,
} from '../vehicleCulling.ts';
import { RIBBON_PAINT_LINE_OFFSET } from '../transitOverlays.ts';

describe('parallelCorridors and vehicleCulling (PR 4a)', () => {
  it('canonicalizeCorridorChains enforces uniform North -> South winding (n5 -> n1) across delta-lat = 0', () => {
    // U-shaped corridor: drops south (n1 -> n2 -> n3), bottoms out at n3, climbs north (n3 -> n4 -> n5).
    // Since n5.lat (40.725) > n1.lat (40.720), canonical North -> South orientation is uniformly n5 -> n4 -> n3 -> n2 -> n1.
    const coords: Record<string, StopCoord> = {
      n1: { lat: 40.72, lon: -74.0 },
      n2: { lat: 40.71, lon: -73.99 },
      n3: { lat: 40.70, lon: -73.98 },
      n4: { lat: 40.712, lon: -73.97 },
      n5: { lat: 40.725, lon: -73.96 },
    };
    const edges = [
      { key: 'n1|n2', a: 'n1', b: 'n2' },
      { key: 'n2|n3', a: 'n2', b: 'n3' },
      { key: 'n3|n4', a: 'n3', b: 'n4' },
      { key: 'n4|n5', a: 'n4', b: 'n5' },
    ];

    const oriented = canonicalizeCorridorChains(edges, (id) => coords[id]);
    const northToSouthSeq = ['n4|n5', 'n3|n4', 'n2|n3', 'n1|n2'].map((k) => oriented.get(k)!);

    assert.deepEqual(northToSouthSeq, [
      ['n5', 'n4'],
      ['n4', 'n3'],
      ['n3', 'n2'],
      ['n2', 'n1'],
    ]);
    // Every consecutive edge chains head-to-tail with zero flip at n3
    for (let i = 0; i < northToSouthSeq.length - 1; i++) {
      assert.equal(northToSouthSeq[i][1], northToSouthSeq[i + 1][0]);
    }
  });

  it('verifies left/right normal ordering matches TransitOverlays line-offset convention', () => {
    // Heading due South (North -> South): right-hand normal points West (east < 0)
    const southNormal = segmentRightNormal(
      { lat: 40.78, lon: -73.98 },
      { lat: 40.75, lon: -73.98 }
    );
    assert.ok(southNormal.east < -0.99);
    assert.ok(Math.abs(southNormal.north) < 0.01);

    // Confirm TransitOverlays reads `delta_offset` via MapLibre `line-offset` interpolation
    assert.ok(Array.isArray(RIBBON_PAINT_LINE_OFFSET));
    assert.equal(RIBBON_PAINT_LINE_OFFSET[0], 'interpolate');
    const serialized = JSON.stringify(RIBBON_PAINT_LINE_OFFSET);
    assert.match(serialized, /delta_offset/);

    const coords: Record<string, StopCoord> = {
      a: { lat: 40.78, lon: -73.98 },
      b: { lat: 40.77, lon: -73.98 },
      c: { lat: 40.76, lon: -73.98 },
    };
    const routes: CorridorRouteInput[] = [
      { id: 'BLUE', mode: 'subway', color: '#0039A6', stopIds: ['a', 'b', 'c'] },
      { id: 'ORANGE', mode: 'subway', color: '#FF6319', stopIds: ['c', 'b', 'a'] },
      { id: 'RED', mode: 'subway', color: '#EE352E', stopIds: ['a', 'b', 'c'] },
    ];
    const segs = buildParallelTrunkSegments(routes, (id) => coords[id]);
    assert.equal(segs.length, 6);

    // Sorted lexicographically: #0039A6 (-1 left/east), #EE352E (0 center), #FF6319 (+1 right/west)
    for (const s of segs) {
      assert.equal(s.laneCount, 3);
      // Both edges oriented North -> South so color sides never swap across segments
      assert.ok(coords[s.fromId].lat > coords[s.toId].lat);
      if (s.color === '#0039A6') assert.equal(s.laneOffset, -1);
      if (s.color === '#EE352E') assert.equal(s.laneOffset, 0);
      if (s.color === '#FF6319') assert.equal(s.laneOffset, 1);
    }
  });

  it('subdivides cross-color express spans, deduplicates same-color express, and keeps ferries at offset 0', () => {
    const coords: Record<string, StopCoord> = {
      a: { lat: 40.78, lon: -73.98 },
      b: { lat: 40.77, lon: -73.98 },
      c: { lat: 40.76, lon: -73.98 },
      d: { lat: 40.75, lon: -73.98 },
    };
    const routes: CorridorRouteInput[] = [
      { id: 'EXP-BLUE', mode: 'subway', color: '#0039A6', stopIds: ['a', 'd'] },
      { id: 'LOC-ORANGE', mode: 'subway', color: '#FF6319', stopIds: ['a', 'b', 'c', 'd'] },
      { id: 'EXP-ORANGE', mode: 'subway', color: '#FF6319', stopIds: ['a', 'd'] },
      { id: 'FERRY-ER', mode: 'ferry', color: '#00A1DE', stopIds: ['a', 'd'] },
    ];
    const segs = buildParallelTrunkSegments(routes, (id) => coords[id]);
    const subwaySegs = segs.filter((s) => s.mode === 'subway');
    const ferrySegs = segs.filter((s) => s.mode === 'ferry');

    assert.equal(subwaySegs.length, 6);
    assert.equal(subwaySegs.some((s) => s.laneOffset === 0), false);
    assert.equal(ferrySegs.length, 1);
    assert.equal(ferrySegs[0].laneOffset, 0);
    assert.equal(ferrySegs[0].laneCount, 1);
  });

  it('applyHeroBunchingHysteresis enforces 18px suppress / 26px restore dead-band without flapping', () => {
    // At zoom 14, worldSize = 512 * 2^14 = 8,388,608 px -> 1 deg lon ~= 23,301.7 px
    // 10 px ~= 0.00043 deg; 22 px ~= 0.00094 deg; 32 px ~= 0.00137 deg
    assert.equal(BUNCH_SUPPRESS_PX, 18);
    assert.equal(BUNCH_RESTORE_PX, 26);

    const makePair = (dLon: number): CullableVehicle[] => [
      { id: 'train-a', lat: 40.75, lon: -73.98 },
      { id: 'train-b', lat: 40.75, lon: -73.98 + dLon },
    ];

    // 1. Closer than 18px (~10px): train-b suppressed
    const step1 = applyHeroBunchingHysteresis(makePair(0.00043), new Set(), 14);
    assert.deepEqual(step1.visible.map((v) => v.id), ['train-a']);
    assert.equal(step1.suppressedIds.has('train-b'), true);

    // 2. Inside dead-band (~22px): previously suppressed train-b STAYS suppressed
    const step2 = applyHeroBunchingHysteresis(makePair(0.00094), step1.suppressedIds, 14);
    assert.deepEqual(step2.visible.map((v) => v.id), ['train-a']);
    assert.equal(step2.suppressedIds.has('train-b'), true);

    // 3. Previously visible pair at ~22px: BOTH stay visible (hysteresis!)
    const step2Visible = applyHeroBunchingHysteresis(makePair(0.00094), new Set(), 14);
    assert.equal(step2Visible.visible.length, 2);

    // 4. Past 26px (~32px): train-b restored
    const step3 = applyHeroBunchingHysteresis(makePair(0.00137), step2.suppressedIds, 14);
    assert.equal(step3.visible.length, 2);
    assert.equal(step3.suppressedIds.size, 0);
  });
});
