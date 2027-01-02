import {
  computeOfflineStreetLeg,
  estimateStreetDistanceMeters,
  makeStreetLegCacheKey,
  segmentsCrossBarrier,
  streetDurationSeconds,
} from '../routing/streetRouting.ts';
import { buildBikeCandidates } from '../routing/bikeCandidates.ts';
import { findOutagesForItinerary } from '../routing/accessibility.ts';
import { computeItineraryCoaching } from '../routing/boardingCoach.ts';
import { assignParetoTags } from '../routing/routingTrust.ts';
import {
  areItinerariesIdentical,
  countTransfers,
  executeDualProfileRouting,
  type RoutingWorkerLike,
} from './routeComparison.ts';
import {
  ROUTING_FLAG_ALLOW_BUS,
  ROUTING_FLAG_NONE,
  ROUTING_FLAG_WHEELCHAIR_ACCESSIBLE,
  type RouteItem,
  type RoutePatternEntry,
  type RoutingProfile,
  type RoutingSegment,
  type RoutingWorkerOutgoingMessage,
  type StopItem,
} from '../types/routing.ts';
import type {
  BikeDock,
  CandidateStopItem,
  DeltaReliabilitySummary,
  EquipmentOutage,
  MultimodalItinerary,
  RouteEndpoint,
  StreetLegSpec,
} from '../types/streetRouting.ts';

export function buildStreetLegFromOffline(params: {
  id: string;
  kind: StreetLegSpec['kind'];
  mode: StreetLegSpec['mode'];
  fromName: string;
  toName: string;
  fromCoord: { lat: number; lng: number };
  toCoord: { lat: number; lng: number };
  fromSnapId?: string;
  toSnapId?: string;
  departureTime: number;
  avoidStairs?: boolean;
  overrideDurationSec?: number;
  overrideDistanceM?: number;
}): StreetLegSpec | null {
  const key = makeStreetLegCacheKey({
    mode: params.mode,
    from: params.fromCoord,
    to: params.toCoord,
    fromSnapId: params.fromSnapId,
    toSnapId: params.toSnapId,
    avoidStairs: params.avoidStairs,
  });

  const routed = computeOfflineStreetLeg({
    key,
    mode: params.mode,
    from: params.fromCoord,
    to: params.toCoord,
    avoidStairs: params.avoidStairs,
    departureUnixSeconds: params.departureTime,
  });

  if (routed.status === 'no_path' || routed.coordinates.length < 2) {
    return null;
  }

  const durationSeconds = Math.max(
    45,
    Math.round(params.overrideDurationSec ?? routed.durationSec)
  );
  const distanceMeters = Math.max(
    10,
    Math.round(params.overrideDistanceM ?? routed.distanceMeters)
  );

  return {
    id: params.id,
    kind: params.kind,
    mode: params.mode,
    fromName: params.fromName,
    toName: params.toName,
    fromCoord: params.fromCoord,
    toCoord: params.toCoord,
    fromSnapId: params.fromSnapId,
    toSnapId: params.toSnapId,
    departureTime: params.departureTime,
    arrivalTime: params.departureTime + durationSeconds,
    durationSeconds,
    distanceMeters,
    coordinates: routed.coordinates,
    steps: routed.steps,
    hydrationStatus: 'heuristic',
    streetProvider: 'fallback_grid',
    avoidStairs: params.avoidStairs,
    advisory: routed.advisory,
  };
}

export async function findCandidateStopsAsync(
  worker: RoutingWorkerLike | null,
  lat: number,
  lon: number,
  stops: StopItem[],
  stopsMap: Map<number, StopItem>,
  options?: {
    maxRadiusMeters?: number;
    maxResults?: number;
    flags?: number;
    timeoutMs?: number;
  }
): Promise<CandidateStopItem[]> {
  const maxRadius = options?.maxRadiusMeters ?? 1200;
  const maxResults = options?.maxResults ?? 3;
  const flags = options?.flags ?? ROUTING_FLAG_NONE;
  const allowBus = (flags & ROUTING_FLAG_ALLOW_BUS) !== 0;
  const timeoutMs = options?.timeoutMs ?? 2500;

  let workerCandidates: CandidateStopItem[] = [];
  if (worker) {
    workerCandidates = await new Promise<CandidateStopItem[]>((resolve) => {
      const queryId = `find-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      let settled = false;
      const done = (items: CandidateStopItem[]) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (typeof worker.removeEventListener === 'function') {
          worker.removeEventListener('message', onMessage);
        }
        resolve(items);
      };
      const onMessage = (event: MessageEvent<RoutingWorkerOutgoingMessage>) => {
        const data = event.data;
        if (data.type === 'STOPS_RESULT' && data.queryId === queryId) {
          done(data.stops);
        } else if (data.type === 'ERROR' && data.queryId === queryId) {
          done([]);
        }
      };
      const timer = setTimeout(() => done([]), timeoutMs);
      if (typeof worker.addEventListener === 'function') {
        worker.addEventListener('message', onMessage);
      }
      worker.postMessage({
        type: 'FIND_STOPS',
        lat,
        lon,
        maxRadiusMeters: maxRadius,
        flags,
        maxResults: maxResults * 3,
        queryId,
      });
    });
  }

  const origin = { lat, lng: lon };
  // Filter WASM results for mode gating & hard water barriers & enrich coordinates if needed
  const validWasm = workerCandidates
    .filter((c) => {
      const st = stopsMap.get(c.stop_id);
      if (!allowBus && st?.t === 'b') return false;
      const coord = st
        ? { lat: st.lat, lng: st.lon }
        : { lat: c.latitude, lng: c.longitude };
      return !segmentsCrossBarrier(origin, coord).blocked;
    })
    .slice(0, maxResults);

  if (validWasm.length > 0) {
    return validWasm;
  }

  // Fallback spatial scan over stops.json (used when walk_graph isn't loaded or outside graph edge)
  const dedupedByName = new Map<string, CandidateStopItem & { scoreDist: number }>();
  for (const s of stops) {
    if (!allowBus && s.t === 'b') continue;
    const coord = { lat: s.lat, lng: s.lon };
    if (segmentsCrossBarrier(origin, coord).blocked) continue;
    const d = estimateStreetDistanceMeters(origin, coord);
    if (d > maxRadius * 1.4) continue;
    const prev = dedupedByName.get(s.name);
    if (prev && prev.scoreDist <= d) continue;
    dedupedByName.set(s.name, {
      stop_id: s.id,
      distance_meters: d,
      walk_duration_sec: streetDurationSeconds(d, 'walk', false),
      latitude: s.lat,
      longitude: s.lon,
      flags: 0,
      shade_percentage: 0,
      pet_index_celsius: 0,
      scoreDist: d,
    });
  }

  return Array.from(dedupedByName.values())
    .sort((a, b) => a.distance_meters - b.distance_meters)
    .slice(0, maxResults)
    .map(({ scoreDist: _omit, ...rest }) => rest);
}

function resolveRouteShortName(
  routeId: number,
  patternsMap?: RoutePatternEntry[] | null
): string | undefined {
  if (!patternsMap || !Array.isArray(patternsMap)) return undefined;
  const entry = patternsMap[routeId];
  return entry?.route_id;
}

export function attachReliabilityMetrics(
  itinerary: MultimodalItinerary,
  patternsMap?: RoutePatternEntry[] | null,
  reliabilitySummary?: DeltaReliabilitySummary | null
): MultimodalItinerary {
  if (!reliabilitySummary || !patternsMap) return itinerary;
  let weightedPct = 0;
  let sampleTotal = 0;
  let count = 0;
  for (const seg of itinerary.segments) {
    if (seg.is_transfer) continue;
    const shortName = resolveRouteShortName(seg.route_id, patternsMap);
    if (!shortName) continue;
    const entry = reliabilitySummary.routes[shortName];
    if (!entry) continue;
    weightedPct += entry.on_time_pct;
    sampleTotal += entry.sample_count;
    count++;
  }
  if (count === 0) return itinerary;
  return {
    ...itinerary,
    reliabilityOnTimePct: Math.round(weightedPct / count),
    reliabilitySampleCount: sampleTotal,
  };
}

export function hydrateTransferStreetLegs(
  segments: RoutingSegment[],
  stopsMap: Map<number, StopItem>,
  avoidStairs: boolean = false
): Record<number, StreetLegSpec> {
  const result: Record<number, StreetLegSpec> = {};
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg.is_transfer || seg.transfer_distance_m <= 40) continue;
    const board = stopsMap.get(seg.board_stop_id);
    const exit = stopsMap.get(seg.exit_stop_id);
    if (!board || !exit) continue;
    const street = buildStreetLegFromOffline({
      id: `xfer-${i}-${board.id}-${exit.id}`,
      kind: 'transfer',
      mode: 'walk',
      fromName: board.name,
      toName: exit.name,
      fromCoord: { lat: board.lat, lng: board.lon },
      toCoord: { lat: exit.lat, lng: exit.lon },
      fromSnapId: String(board.id),
      toSnapId: String(exit.id),
      avoidStairs,
      departureTime: seg.departure_time,
      overrideDurationSec: Math.max(60, seg.arrival_time - seg.departure_time),
    });
    if (street) {
      result[i] = street;
    }
  }
  return result;
}

export function collectActiveStreetLegs(
  itinerary: MultimodalItinerary | null | undefined
): StreetLegSpec[] {
  if (!itinerary) return [];
  const legs: StreetLegSpec[] = [];
  if (itinerary.accessLeg) legs.push(itinerary.accessLeg);
  if (itinerary.directLeg) legs.push(itinerary.directLeg);
  if (itinerary.transferStreetLegs) {
    for (const k of Object.keys(itinerary.transferStreetLegs).sort(
      (a, b) => Number(a) - Number(b)
    )) {
      legs.push(itinerary.transferStreetLegs[Number(k)]);
    }
  }
  if (itinerary.egressLeg) legs.push(itinerary.egressLeg);
  return legs;
}

export interface PlanMultimodalParams {
  worker: RoutingWorkerLike;
  origin: RouteEndpoint;
  destination: RouteEndpoint;
  departureTimestamp: number;
  stops: StopItem[];
  stopsMap: Map<number, StopItem>;
  /** Stops keyed by engine timetable index when stops.json IDs differ from timetable indices */
  engineStopsMap?: Map<number, StopItem>;
  getTimetableIndex?: (stop: StopItem) => number;
  routesMap?: Map<string, RouteItem>;
  patternsMap?: RoutePatternEntry[] | null;
  reliabilitySummary?: DeltaReliabilitySummary | null;
  bikeDocks?: BikeDock[];
  outages?: EquipmentOutage[];
  avoidStairs?: boolean;
  allowBus?: boolean;
  includeLessWalking?: boolean;
  activeSortProfile?: RoutingProfile;
  maxWalkAccessMeters?: number;
}

export interface PlanMultimodalResult {
  itineraries: MultimodalItinerary[];
  fastestSegments: RoutingSegment[] | null;
  fewestTransfersSegments: RoutingSegment[] | null;
  lessWalkingSegments: RoutingSegment[] | null;
  originCandidates: CandidateStopItem[];
  destCandidates: CandidateStopItem[];
}

export async function planMultimodalRoutes(
  params: PlanMultimodalParams
): Promise<PlanMultimodalResult> {
  const {
    worker,
    origin,
    destination,
    departureTimestamp,
    stops,
    stopsMap,
    engineStopsMap,
    getTimetableIndex,
    routesMap,
    patternsMap,
    reliabilitySummary,
    bikeDocks = [],
    outages = [],
    avoidStairs = false,
    allowBus = false,
    includeLessWalking = false,
    activeSortProfile = 'fastest',
    maxWalkAccessMeters = 1200,
  } = params;

  const displayStopsMap =
    engineStopsMap && engineStopsMap.size > 0 ? engineStopsMap : stopsMap;
  const toEngineStopId = (candidateId: number): number => {
    const stopItem = stopsMap.get(candidateId);
    if (stopItem && getTimetableIndex) {
      return getTimetableIndex(stopItem);
    }
    return candidateId;
  };

  const accessFlags = avoidStairs
    ? ROUTING_FLAG_WHEELCHAIR_ACCESSIBLE
    : ROUTING_FLAG_NONE;
  const routingFlags =
    accessFlags | (allowBus ? ROUTING_FLAG_ALLOW_BUS : ROUTING_FLAG_NONE);

  const originCandidates: CandidateStopItem[] =
    origin.kind === 'stop' && origin.stopId !== undefined
      ? [
          {
            stop_id: origin.stopId,
            distance_meters: 0,
            walk_duration_sec: 0,
            latitude: origin.lat,
            longitude: origin.lng,
            flags: accessFlags,
            shade_percentage: 0,
            pet_index_celsius: 0,
          },
        ]
      : await findCandidateStopsAsync(
          worker,
          origin.lat,
          origin.lng,
          stops,
          stopsMap,
          { maxRadiusMeters: maxWalkAccessMeters, maxResults: 3, flags: accessFlags }
        );

  const destCandidates: CandidateStopItem[] =
    destination.kind === 'stop' && destination.stopId !== undefined
      ? [
          {
            stop_id: destination.stopId,
            distance_meters: 0,
            walk_duration_sec: 0,
            latitude: destination.lat,
            longitude: destination.lng,
            flags: accessFlags,
            shade_percentage: 0,
            pet_index_celsius: 0,
          },
        ]
      : await findCandidateStopsAsync(
          worker,
          destination.lat,
          destination.lng,
          stops,
          stopsMap,
          { maxRadiusMeters: maxWalkAccessMeters, maxResults: 3, flags: accessFlags }
        );

  const collected: MultimodalItinerary[] = [];
  let bestFastestSegs: RoutingSegment[] | null = null;
  let bestFewestSegs: RoutingSegment[] | null = null;

  // 1. Direct Walk candidate (up to 4.5 km, respecting water barriers / bridges)
  const directWalk = buildStreetLegFromOffline({
    id: 'direct-walk',
    kind: 'direct',
    mode: 'walk',
    fromName: origin.label,
    toName: destination.label,
    fromCoord: { lat: origin.lat, lng: origin.lng },
    toCoord: { lat: destination.lat, lng: destination.lng },
    fromSnapId: origin.stopId !== undefined ? String(origin.stopId) : undefined,
    toSnapId:
      destination.stopId !== undefined ? String(destination.stopId) : undefined,
    avoidStairs,
    departureTime: departureTimestamp,
  });
  if (directWalk && directWalk.distanceMeters <= 4500) {
    const durMin = Math.max(1, Math.round(directWalk.durationSeconds / 60));
    collected.push({
      id: 'itinerary-direct-walk',
      profile: 'fastest',
      profiles: ['fastest'],
      paretoTag: 'Direct Walk',
      segments: [],
      directLeg: directWalk,
      departureTime: departureTimestamp,
      arrivalTime: directWalk.arrivalTime,
      durationSeconds: directWalk.durationSeconds,
      durationMinutes: durMin,
      transferCount: 0,
      isDeduped: false,
      totalWalkMinutes: durMin,
      totalBikeMinutes: 0,
      usesBikeShare: false,
      hydrationState: 'heuristic',
    });
  }

  // 2. WASM RAPTOR queries over top candidate pairs (limit to 4 pairs for speed)
  const pairs: Array<{ orig: CandidateStopItem; dst: CandidateStopItem }> = [];
  for (const orig of originCandidates.slice(0, 2)) {
    for (const dst of destCandidates.slice(0, 2)) {
      if (orig.stop_id === dst.stop_id) continue;
      pairs.push({ orig, dst });
    }
  }
  if (pairs.length === 0 && originCandidates[0] && destCandidates[0]) {
    if (originCandidates[0].stop_id !== destCandidates[0].stop_id) {
      pairs.push({ orig: originCandidates[0], dst: destCandidates[0] });
    }
  }

  let bestLessWalkSegs: RoutingSegment[] | null = null;

  for (const { orig, dst } of pairs.slice(0, 4)) {
    const origStop = stopsMap.get(orig.stop_id) ?? displayStopsMap.get(orig.stop_id);
    const dstStop = stopsMap.get(dst.stop_id) ?? displayStopsMap.get(dst.stop_id);

    let accessLeg: StreetLegSpec | undefined;
    if (origin.kind !== 'stop' || origin.stopId !== orig.stop_id) {
      const builtAccess = buildStreetLegFromOffline({
        id: `acc-${orig.stop_id}`,
        kind: 'access',
        mode: 'walk',
        fromName: origin.label,
        toName: origStop?.name || `Stop ${orig.stop_id}`,
        fromCoord: { lat: origin.lat, lng: origin.lng },
        toCoord: origStop
          ? { lat: origStop.lat, lng: origStop.lon }
          : { lat: orig.latitude, lng: orig.longitude },
        toSnapId: String(orig.stop_id),
        avoidStairs,
        departureTime: departureTimestamp,
        overrideDurationSec:
          orig.walk_duration_sec > 0 ? orig.walk_duration_sec : undefined,
        overrideDistanceM:
          orig.distance_meters > 0 ? orig.distance_meters : undefined,
      });
      if (!builtAccess) continue;
      accessLeg = builtAccess;
    }

    const transitDepTimestamp = accessLeg
      ? accessLeg.arrivalTime
      : departureTimestamp;

    const { fastest, fewestTransfers, lessWalking } = await executeDualProfileRouting(
      worker,
      toEngineStopId(orig.stop_id),
      toEngineStopId(dst.stop_id),
      transitDepTimestamp,
      {
        baseFlags: routingFlags,
        parallel: includeLessWalking,
        includeLessWalking,
      }
    );

    const buildTransitCard = (
      segs: RoutingSegment[],
      profile: RoutingProfile,
      profiles: RoutingProfile[],
      isDeduped: boolean
    ): MultimodalItinerary | null => {
      if (!segs || segs.length === 0) return null;
      const lastSeg = segs[segs.length - 1];
      let egressLeg: StreetLegSpec | undefined;
      if (destination.kind !== 'stop' || destination.stopId !== dst.stop_id) {
        const builtEgress = buildStreetLegFromOffline({
          id: `egr-${dst.stop_id}-${profile}`,
          kind: 'egress',
          mode: 'walk',
          fromName: dstStop?.name || `Stop ${dst.stop_id}`,
          toName: destination.label,
          fromCoord: dstStop
            ? { lat: dstStop.lat, lng: dstStop.lon }
            : { lat: dst.latitude, lng: dst.longitude },
          toCoord: { lat: destination.lat, lng: destination.lng },
          fromSnapId: String(dst.stop_id),
          avoidStairs,
          departureTime: lastSeg.arrival_time,
          overrideDurationSec:
            dst.walk_duration_sec > 0 ? dst.walk_duration_sec : undefined,
          overrideDistanceM:
            dst.distance_meters > 0 ? dst.distance_meters : undefined,
        });
        if (!builtEgress) return null;
        egressLeg = builtEgress;
      }

      const transferStreetLegs = hydrateTransferStreetLegs(
        segs,
        displayStopsMap,
        avoidStairs
      );
      const arr = egressLeg ? egressLeg.arrivalTime : lastSeg.arrival_time;
      const dep = accessLeg ? accessLeg.departureTime : segs[0].departure_time;
      const durationSeconds = Math.max(60, arr - dep);
      const transferWalkMin = Object.values(transferStreetLegs).reduce(
        (acc, l) => acc + Math.max(1, Math.round(l.durationSeconds / 60)),
        0
      );
      const accMin = accessLeg
        ? Math.max(1, Math.round(accessLeg.durationSeconds / 60))
        : 0;
      const egrMin = egressLeg
        ? Math.max(1, Math.round(egressLeg.durationSeconds / 60))
        : 0;

      const coaching = computeItineraryCoaching({
        segments: segs,
        stopsMap: displayStopsMap,
        patternsMap,
        routesMap,
        destinationCoord: { lat: destination.lat, lng: destination.lng },
      });

      const base: MultimodalItinerary = {
        id: `${isDeduped ? 'itinerary-optimal-deduped' : `itinerary-${profile}`}-${orig.stop_id}-${dst.stop_id}`,
        profile,
        profiles,
        paretoTag:
          profile === 'fewest_transfers'
            ? 'Fewest Transfers'
            : profile === 'less_walking'
              ? 'Less Walking'
              : 'Fastest',
        segments: segs,
        accessLeg,
        egressLeg,
        transferStreetLegs,
        departureTime: dep,
        arrivalTime: arr,
        durationSeconds,
        durationMinutes: Math.max(1, Math.round(durationSeconds / 60)),
        transferCount: countTransfers(segs),
        isDeduped,
        totalWalkMinutes: accMin + transferWalkMin + egrMin,
        totalBikeMinutes: 0,
        usesBikeShare: false,
        hydrationState: 'heuristic',
        accessibilityWarnings: findOutagesForItinerary(
          segs,
          displayStopsMap,
          outages,
          {
            includeEscalators: avoidStairs,
          }
        ),
        boardingCoachByLegIndex: coaching.byLegIndex,
        boardingHeadline: coaching.headline,
      };

      return attachReliabilityMetrics(base, patternsMap, reliabilitySummary);
    };

    const hasF = fastest.length > 0;
    const hasT = fewestTransfers.length > 0;
    const hasW = lessWalking.length > 0;

    if (hasF && !bestFastestSegs) bestFastestSegs = fastest;
    if (hasT && !bestFewestSegs) bestFewestSegs = fewestTransfers;
    if (hasW && !bestLessWalkSegs) bestLessWalkSegs = lessWalking;

    if (hasF && hasT && areItinerariesIdentical(fastest, fewestTransfers)) {
      const card = buildTransitCard(
        fastest,
        'fastest',
        ['fastest', 'fewest_transfers'],
        true
      );
      if (card) collected.push(card);
    } else {
      if (hasF) {
        const c1 = buildTransitCard(fastest, 'fastest', ['fastest'], false);
        if (c1) collected.push(c1);
      }
      if (hasT) {
        const c2 = buildTransitCard(
          fewestTransfers,
          'fewest_transfers',
          ['fewest_transfers'],
          false
        );
        if (c2) collected.push(c2);
      }
    }
    if (
      hasW &&
      !areItinerariesIdentical(lessWalking, fastest) &&
      !areItinerariesIdentical(lessWalking, fewestTransfers)
    ) {
      const c3 = buildTransitCard(lessWalking, 'less_walking', ['less_walking'], false);
      if (c3) collected.push(c3);
    }
  }

  // Keep best fastest transit, fewest-transfer transit, and Direct Walk (if competitive <= 22 min or faster)
  const transitOnly = collected.filter((c) => !c.directLeg);
  const directWalkCards = collected.filter(
    (c) =>
      c.directLeg &&
      (transitOnly.length === 0 ||
        c.durationMinutes <= 22 ||
        c.arrivalTime <= Math.min(...transitOnly.map((t) => t.arrivalTime)) + 5 * 60)
  );

  transitOnly.sort((a, b) => {
    if (activeSortProfile === 'fewest_transfers') {
      return a.transferCount - b.transferCount || a.arrivalTime - b.arrivalTime;
    }
    return a.arrivalTime - b.arrivalTime || a.transferCount - b.transferCount;
  });

  // Dedupe repeated transit chains (keep best per signature)
  const seenSegKey = new Set<string>();
  const finalTransit: MultimodalItinerary[] = [];
  for (const c of transitOnly) {
    const sig = c.segments
      .map((s) => `${s.board_stop_id}-${s.exit_stop_id}-${s.route_id}`)
      .join('|');
    if (seenSegKey.has(sig)) continue;
    seenSegKey.add(sig);
    finalTransit.push(c);
    if (finalTransit.length >= 2) break;
  }

  // Also preserve canonical top IDs when single station-to-station query matches legacy expectations
  if (
    origin.kind === 'stop' &&
    destination.kind === 'stop' &&
    finalTransit.length > 0
  ) {
    bestFastestSegs =
      finalTransit.find((t) => t.profiles.includes('fastest'))?.segments ??
      bestFastestSegs;
    bestFewestSegs =
      finalTransit.find((t) => t.profiles.includes('fewest_transfers'))?.segments ??
      bestFewestSegs;
  }

  // 3. Citi Bike Classic, E-Bike & Bike+Transit Hybrid candidates
  let bikeCards: MultimodalItinerary[] = [];
  if (bikeDocks.length > 0) {
    try {
      const rawBikes = await buildBikeCandidates({
        origin,
        destination,
        departureTimestamp,
        bikeDocks,
        stops,
        stopsMap: displayStopsMap,
        destCandidates,
        avoidStairs,
        baseFlags: routingFlags,
        getTimetableIndex,
        worker,
      });
      bikeCards = rawBikes.map((c) => {
        const withRel = attachReliabilityMetrics(c, patternsMap, reliabilitySummary);
        if (withRel.segments.length === 0) return withRel;
        const coaching = computeItineraryCoaching({
          segments: withRel.segments,
          stopsMap: displayStopsMap,
          patternsMap,
          routesMap,
          destinationCoord: { lat: destination.lat, lng: destination.lng },
        });
        return {
          ...withRel,
          boardingCoachByLegIndex: coaching.byLegIndex,
          boardingHeadline: coaching.headline,
        };
      });
    } catch {
      bikeCards = [];
    }
  }

  const combined = assignParetoTags(
    [...directWalkCards, ...finalTransit, ...bikeCards].sort(
      (a, b) => a.arrivalTime - b.arrivalTime || a.transferCount - b.transferCount
    )
  );

  return {
    itineraries: combined.slice(0, 5),
    fastestSegments: bestFastestSegs,
    fewestTransfersSegments: bestFewestSegs,
    lessWalkingSegments: bestLessWalkSegs,
    originCandidates,
    destCandidates,
  };
}
