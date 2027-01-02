import { haversineMeters } from '../routing/geoMath.ts';

export type CorridorMode = 'subway' | 'rail' | 'bus' | 'ferry';

export interface CorridorRouteInput {
  id: string;
  mode: CorridorMode;
  color: string;
  stopIds: string[];
}

export interface StopCoord {
  lat: number;
  lon: number;
}

export interface StopCoordLookup {
  (stopId: string): StopCoord | undefined;
}

export interface ElementarySegment {
  mode: CorridorMode;
  color: string; // canonical uppercase hex
  routeId: string;
  fromId: string;
  toId: string;
}

export interface OffsetSegment extends ElementarySegment {
  /**
   * Symmetric lane slot centered at 0 matching MapLibre `line-offset` / `RIBBON_PAINT_LINE_OFFSET`
   * sign convention (positive = right of forward segment heading, negative = left):
   * 1 lane -> 0; 2 lanes -> -0.5 / +0.5; 3 lanes -> -1 / 0 / +1.
   */
  laneOffset: number;
  laneCount: number;
}

function undirectedKey(a: string, b: string): string {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

function toLngCoord(c: StopCoord): { lat: number; lng: number } {
  return { lat: c.lat, lng: c.lon };
}

/**
 * Check whether an express/skip-stop segment `(a, b)` rides collinearly along a stopping
 * route's intermediate stop sequence. Returns `[a, m1, ..., b]` or `null` if distinct geometry.
 */
function findCollinearSubdivision(
  a: string,
  b: string,
  candidates: CorridorRouteInput[],
  excludeRouteId: string,
  getCoord: StopCoordLookup,
  maxDetourRatio = 1.18
): string[] | null {
  const sA = getCoord(a);
  const sB = getCoord(b);
  if (!sA || !sB) return null;
  const directM = Math.max(1, haversineMeters(toLngCoord(sA), toLngCoord(sB)));

  let bestSeq: string[] | null = null;
  let bestSpan = 0;

  for (const cand of candidates) {
    if (cand.id === excludeRouteId) continue;
    const idxA = cand.stopIds.indexOf(a);
    if (idxA === -1) continue;
    const idxB = cand.stopIds.indexOf(b);
    if (idxB === -1) continue;
    const span = Math.abs(idxB - idxA);
    if (span < 2 || span > 16) continue;

    const lo = Math.min(idxA, idxB);
    const hi = Math.max(idxA, idxB);
    let pathM = 0;
    const seq: string[] = [];
    let valid = true;
    for (let k = lo; k <= hi; k++) {
      const sid = cand.stopIds[k];
      seq.push(sid);
      if (k > lo) {
        const p0 = getCoord(cand.stopIds[k - 1]);
        const p1 = getCoord(sid);
        if (!p0 || !p1) {
          valid = false;
          break;
        }
        pathM += haversineMeters(toLngCoord(p0), toLngCoord(p1));
      }
    }
    if (!valid || pathM > directM * maxDetourRatio) continue;
    if (idxA > idxB) seq.reverse();
    if (span > bestSpan) {
      bestSpan = span;
      bestSeq = seq;
    }
  }

  return bestSeq;
}

function compareTrunkColors(a: string, b: string): number {
  return a.localeCompare(b);
}

/**
 * Canonical orientation (North -> South, or West -> East when latitudes match).
 * Evaluated ONCE per contiguous shared corridor chain — never per isolated segment —
 * so curved crossings and loops crossing Δlat = 0 never flip offset sides mid-corridor.
 */
export function isCanonicalChainOrientation(
  startCoord: StopCoord,
  endCoord: StopCoord
): boolean {
  const dLat = startCoord.lat - endCoord.lat;
  if (Math.abs(dLat) > 1e-6) {
    return dLat > 0; // North -> South
  }
  return startCoord.lon <= endCoord.lon; // West -> East
}

/**
 * Compute the unit right-hand screen normal for a directed segment `(from -> to)` in
 * East-North coordinates, matching MapLibre `line-offset` (+ = right of travel, - = left).
 */
export function segmentRightNormal(
  from: StopCoord,
  to: StopCoord
): { east: number; north: number } {
  const dEast = to.lon - from.lon;
  const dNorth = to.lat - from.lat;
  const len = Math.hypot(dEast, dNorth) || 1;
  // Right-hand perpendicular of (dEast, dNorth) is (dNorth, -dEast)
  return { east: dNorth / len, north: -dEast / len };
}

/**
 * Build contiguous non-branching chains over undirected edges sharing an exact color
 * signature, orienting each chain ONCE from its endpoints to prevent Δlat = 0 flips.
 */
export function canonicalizeCorridorChains(
  edges: Array<{ key: string; a: string; b: string }>,
  getCoord: StopCoordLookup
): Map<string, [string, string]> {
  const adj = new Map<string, Array<{ neighbor: string; edgeKey: string }>>();
  const edgeSet = new Set<string>();

  for (const e of edges) {
    if (edgeSet.has(e.key)) continue;
    edgeSet.add(e.key);
    const listA = adj.get(e.a) ?? [];
    listA.push({ neighbor: e.b, edgeKey: e.key });
    adj.set(e.a, listA);
    const listB = adj.get(e.b) ?? [];
    listB.push({ neighbor: e.a, edgeKey: e.key });
    adj.set(e.b, listB);
  }

  const visited = new Set<string>();
  const oriented = new Map<string, [string, string]>();

  const walkChain = (
    startNode: string,
    firstEdge: { neighbor: string; edgeKey: string }
  ) => {
    const chain: Array<{ from: string; to: string; edgeKey: string }> = [];
    let cur = startNode;
    let next = firstEdge;

    while (true) {
      visited.add(next.edgeKey);
      chain.push({ from: cur, to: next.neighbor, edgeKey: next.edgeKey });
      cur = next.neighbor;

      const neighbors = adj.get(cur) ?? [];
      if (neighbors.length !== 2) break;
      const forward = neighbors.find((n) => !visited.has(n.edgeKey));
      if (!forward) break;
      next = forward;
    }

    const headCoord = getCoord(chain[0].from);
    const tailCoord = getCoord(chain[chain.length - 1].to);
    const keepOrder =
      headCoord && tailCoord
        ? isCanonicalChainOrientation(headCoord, tailCoord)
        : chain[0].from <= chain[chain.length - 1].to;

    for (const step of chain) {
      oriented.set(
        step.edgeKey,
        keepOrder ? [step.from, step.to] : [step.to, step.from]
      );
    }
  };

  const nodes = [...adj.keys()].sort();
  for (const node of nodes) {
    const list = adj.get(node) ?? [];
    if (list.length === 2) continue;
    for (const edge of list) {
      if (!visited.has(edge.edgeKey)) {
        walkChain(node, edge);
      }
    }
  }

  for (const node of nodes) {
    const list = adj.get(node) ?? [];
    for (const edge of list) {
      if (!visited.has(edge.edgeKey)) {
        walkChain(node, edge);
      }
    }
  }

  return oriented;
}

/**
 * Compute deduplicated, express-subdivided, corridor-wound parallel trunk segments
 * with symmetric lane offsets compatible with `RIBBON_PAINT_LINE_OFFSET` (`delta_offset`).
 */
export function buildParallelTrunkSegments(
  routes: CorridorRouteInput[],
  getCoord: StopCoordLookup
): OffsetSegment[] {
  const routesByModeAndColor = new Map<string, CorridorRouteInput[]>();
  const subwayRoutes: CorridorRouteInput[] = [];

  for (const r of routes) {
    const key = `${r.mode}|${r.color.toUpperCase()}`;
    const list = routesByModeAndColor.get(key) ?? [];
    list.push(r);
    routesByModeAndColor.set(key, list);
    if (r.mode === 'subway') subwayRoutes.push(r);
  }

  const emittedTrunks = new Set<string>();
  const elementary: ElementarySegment[] = [];

  for (const route of routes) {
    const canonicalColor = route.color.toUpperCase();
    const sameColorSiblings =
      routesByModeAndColor.get(`${route.mode}|${canonicalColor}`) ?? [];

    for (let i = 0; i < route.stopIds.length - 1; i++) {
      const a = route.stopIds[i];
      const b = route.stopIds[i + 1];

      if (route.mode === 'subway') {
        // 1. Skip same-color express overlay already covered collinearly by a same-color local
        if (
          sameColorSiblings.length >= 2 &&
          findCollinearSubdivision(a, b, sameColorSiblings, route.id, getCoord, 1.22)
        ) {
          continue;
        }

        // 2. Subdivide cross-color express spans across shared corridor stations
        const crossSub = findCollinearSubdivision(
          a,
          b,
          subwayRoutes,
          route.id,
          getCoord,
          1.18
        );
        const seq = crossSub ?? [a, b];
        for (let k = 0; k < seq.length - 1; k++) {
          const u = seq[k];
          const v = seq[k + 1];
          const pair = undirectedKey(u, v);
          const trunkKey = `${route.mode}|${canonicalColor}|${pair}`;
          if (emittedTrunks.has(trunkKey)) continue;
          emittedTrunks.add(trunkKey);
          elementary.push({
            mode: route.mode,
            color: canonicalColor,
            routeId: route.id,
            fromId: u,
            toId: v,
          });
        }
        continue;
      }

      const pair = undirectedKey(a, b);
      const trunkKey = `${route.mode}|${canonicalColor}|${pair}`;
      if (emittedTrunks.has(trunkKey)) continue;
      emittedTrunks.add(trunkKey);
      elementary.push({
        mode: route.mode,
        color: canonicalColor,
        routeId: route.id,
        fromId: a,
        toId: b,
      });
    }
  }

  const colorsByPair = new Map<string, Set<string>>();
  const pairSample = new Map<string, [string, string]>();

  for (const seg of elementary) {
    if (seg.mode === 'ferry') continue;
    const pair = undirectedKey(seg.fromId, seg.toId);
    const set = colorsByPair.get(pair) ?? new Set<string>();
    set.add(seg.color);
    colorsByPair.set(pair, set);
    if (!pairSample.has(pair)) pairSample.set(pair, [seg.fromId, seg.toId]);
  }

  const edgesByColorSig = new Map<
    string,
    Array<{ key: string; a: string; b: string }>
  >();
  for (const [pair, colorSet] of colorsByPair.entries()) {
    if (colorSet.size < 2) continue;
    const sig = [...colorSet].sort(compareTrunkColors).join(',');
    const sample = pairSample.get(pair)!;
    const list = edgesByColorSig.get(sig) ?? [];
    list.push({ key: pair, a: sample[0], b: sample[1] });
    edgesByColorSig.set(sig, list);
  }

  const orientedByPair = new Map<string, [string, string]>();
  for (const edges of edgesByColorSig.values()) {
    const chainMap = canonicalizeCorridorChains(edges, getCoord);
    for (const [k, v] of chainMap.entries()) {
      orientedByPair.set(k, v);
    }
  }

  return elementary.map((seg) => {
    if (seg.mode === 'ferry') {
      return { ...seg, laneOffset: 0, laneCount: 1 };
    }
    const pair = undirectedKey(seg.fromId, seg.toId);
    const colorSet = colorsByPair.get(pair);
    if (!colorSet || colorSet.size < 2) {
      return { ...seg, laneOffset: 0, laneCount: 1 };
    }

    const sortedColors = [...colorSet].sort(compareTrunkColors);
    const laneCount = sortedColors.length;
    const idx = sortedColors.indexOf(seg.color);
    const laneOffset = idx - (laneCount - 1) / 2;
    const oriented = orientedByPair.get(pair);

    return {
      ...seg,
      fromId: oriented ? oriented[0] : seg.fromId,
      toId: oriented ? oriented[1] : seg.toId,
      laneOffset,
      laneCount,
    };
  });
}
