import { haversineMeters, walkMinutes } from './geoMath.ts';
import {
  computeOfflineStreetLeg,
  estimateCitiBikeCostUsd,
  evaluateDockGate,
  makeStreetLegCacheKey,
  segmentsCrossBarrier,
} from './streetRouting.ts';
import { executeDualProfileRouting, type RoutingWorkerLike } from '../utils/routeComparison.ts';
import type { StopItem, RoutingSegment } from '../types/routing.ts';
import type {
  BikeDock,
  MultimodalItinerary,
  RouteEndpoint,
  StreetLegSpec,
} from '../types/streetRouting.ts';

function buildBikeStreetLeg(params: {
  id: string;
  kind: StreetLegSpec['kind'];
  variant: 'classic' | 'ebike';
  fromName: string;
  toName: string;
  pickupDock: BikeDock;
  dropoffDock: BikeDock;
  departureTime: number;
  avoidStairs?: boolean;
  extraBufferSec?: number;
  extraAdvisory?: string;
}): StreetLegSpec | null {
  const streetMode = params.variant === 'ebike' ? 'ebike' : 'bike';
  const fromCoord = { lat: params.pickupDock.lat, lng: params.pickupDock.lng };
  const toCoord = { lat: params.dropoffDock.lat, lng: params.dropoffDock.lng };
  const key = makeStreetLegCacheKey({
    mode: streetMode,
    from: fromCoord,
    to: toCoord,
    fromSnapId: params.pickupDock.id,
    toSnapId: params.dropoffDock.id,
    avoidStairs: params.avoidStairs,
  });

  const routed = computeOfflineStreetLeg({
    key,
    mode: streetMode,
    from: fromCoord,
    to: toCoord,
    avoidStairs: params.avoidStairs,
    departureUnixSeconds: params.departureTime,
  });

  if (routed.status === 'no_path' || routed.coordinates.length < 2) {
    return null;
  }

  const gate = evaluateDockGate(params.pickupDock, params.dropoffDock, params.variant);
  if (!gate.feasible) return null;

  const durationSeconds = Math.max(
    120,
    routed.durationSec + (params.extraBufferSec ?? 0)
  );
  const rideMin = Math.max(2, Math.round(durationSeconds / 60));
  const advisory = [routed.advisory, params.extraAdvisory].filter(Boolean).join(' ');

  return {
    id: params.id,
    kind: params.kind,
    mode: streetMode,
    fromName: params.fromName,
    toName: params.toName,
    fromCoord,
    toCoord,
    fromSnapId: params.pickupDock.id,
    toSnapId: params.dropoffDock.id,
    departureTime: params.departureTime,
    arrivalTime: params.departureTime + durationSeconds,
    durationSeconds,
    distanceMeters: routed.distanceMeters,
    coordinates: routed.coordinates,
    steps: routed.steps,
    hydrationStatus: 'heuristic',
    streetProvider: 'fallback_grid',
    avoidStairs: params.avoidStairs,
    advisory: advisory || undefined,
    bikeVariant: params.variant,
    estimatedCostUsd: estimateCitiBikeCostUsd(params.variant, rideMin),
    pickupDock: {
      id: params.pickupDock.id,
      name: params.pickupDock.name,
      bikes: params.pickupDock.bikesAvailable,
      ebikes: params.pickupDock.ebikesAvailable,
      gateScore: gate.gPick,
    },
    dropoffDock: {
      id: params.dropoffDock.id,
      name: params.dropoffDock.name,
      docks: params.dropoffDock.docksAvailable,
      gateScore: gate.gDrop,
    },
  };
}

function buildWalkToDock(
  id: string,
  kind: 'access' | 'egress',
  fromName: string,
  toName: string,
  fromCoord: { lat: number; lng: number },
  toCoord: { lat: number; lng: number },
  fromSnapId: string | undefined,
  toSnapId: string | undefined,
  departureTime: number,
  avoidStairs?: boolean
): StreetLegSpec | null {
  const key = makeStreetLegCacheKey({
    mode: 'walk',
    from: fromCoord,
    to: toCoord,
    fromSnapId,
    toSnapId,
    avoidStairs,
  });
  const routed = computeOfflineStreetLeg({
    key,
    mode: 'walk',
    from: fromCoord,
    to: toCoord,
    avoidStairs,
    departureUnixSeconds: departureTime,
  });
  if (routed.status === 'no_path' || routed.coordinates.length < 2) {
    return null;
  }
  const durationSeconds = Math.max(45, routed.durationSec);
  return {
    id,
    kind,
    mode: 'walk',
    fromName,
    toName,
    fromCoord,
    toCoord,
    fromSnapId,
    toSnapId,
    departureTime,
    arrivalTime: departureTime + durationSeconds,
    durationSeconds,
    distanceMeters: routed.distanceMeters,
    coordinates: routed.coordinates,
    steps: routed.steps,
    hydrationStatus: 'heuristic',
    streetProvider: 'fallback_grid',
    avoidStairs,
    advisory: routed.advisory,
  };
}

export interface BuildBikeCandidatesParams {
  origin: RouteEndpoint;
  destination: RouteEndpoint;
  departureTimestamp: number;
  bikeDocks: BikeDock[];
  stops: StopItem[];
  stopsMap: Map<number, StopItem>;
  destCandidates: Array<{ stop_id: number; distance_meters: number; walk_duration_sec: number }>;
  avoidStairs?: boolean;
  baseFlags?: number;
  getTimetableIndex?: (stop: StopItem) => number;
  worker?: RoutingWorkerLike | null;
}

/**
 * Generates barrier-safe, GBFS dock-gated Direct Citi Bike (Classic + E-Bike)
 * and Bike + Subway hybrid candidates.
 */
export async function buildBikeCandidates(
  params: BuildBikeCandidatesParams
): Promise<MultimodalItinerary[]> {
  const {
    origin,
    destination,
    departureTimestamp,
    bikeDocks,
    stops,
    stopsMap,
    destCandidates,
    avoidStairs,
    baseFlags = 0,
    getTimetableIndex,
    worker,
  } = params;

  const toEngineStopId = (id: number): number => {
    const st = stopsMap.get(id);
    if (st && getTimetableIndex) return getTimetableIndex(st);
    return id;
  };

  if (!bikeDocks || bikeDocks.length === 0) return [];

  const originCoord = { lat: origin.lat, lng: origin.lng };
  const destCoord = { lat: destination.lat, lng: destination.lng };
  const directDist = haversineMeters(originCoord, destCoord);

  const pickupDocks = bikeDocks
    .map((dock) => ({
      dock,
      dist: haversineMeters(originCoord, { lat: dock.lat, lng: dock.lng }),
    }))
    .filter(
      (d) =>
        d.dist <= 850 &&
        d.dock.bikesAvailable + d.dock.ebikesAvailable > 0 &&
        d.dock.isRenting !== false &&
        !segmentsCrossBarrier(originCoord, { lat: d.dock.lat, lng: d.dock.lng }).blocked
    )
    .sort((a, b) => a.dist - b.dist)
    .slice(0, 3);

  if (pickupDocks.length === 0) return [];

  const results: MultimodalItinerary[] = [];

  // 1. Direct Citi Bike (Classic + E-Bike) for 350m..7.5km trips
  if (directDist >= 350 && directDist <= 7500) {
    const dropoffDocks = bikeDocks
      .map((dock) => ({
        dock,
        dist: haversineMeters(destCoord, { lat: dock.lat, lng: dock.lng }),
      }))
      .filter(
        (d) =>
          d.dist <= 850 &&
          d.dock.docksAvailable > 0 &&
          d.dock.isReturning !== false &&
          !segmentsCrossBarrier({ lat: d.dock.lat, lng: d.dock.lng }, destCoord).blocked
      )
      .sort((a, b) => a.dist - b.dist)
      .slice(0, 3);

    for (const p of pickupDocks) {
      let builtAny = false;
      for (const d of dropoffDocks) {
        if (p.dock.id === d.dock.id) continue;

        const variants: Array<'classic' | 'ebike'> = [];
        if (p.dock.bikesAvailable > 0) variants.push('classic');
        if (p.dock.ebikesAvailable > 0) variants.push('ebike');

        for (const variant of variants) {
          const gate = evaluateDockGate(p.dock, d.dock, variant);
          if (!gate.feasible) continue;

          const lowStock =
            (variant === 'ebike' ? p.dock.ebikesAvailable : p.dock.bikesAvailable) <= 2 ||
            d.dock.docksAvailable <= 3;
          const extraBufferSec = lowStock ? 120 : 0;
          const extraAdvisory = lowStock
            ? 'Low dock availability — +2 min buffer added.'
            : undefined;

          let cursor = departureTimestamp;
          let accessLeg: StreetLegSpec | undefined;
          if (p.dist >= 45) {
            const w1 = buildWalkToDock(
              `bike-acc-${variant}-${p.dock.id}`,
              'access',
              origin.label,
              `Citi Bike: ${p.dock.name}`,
              originCoord,
              { lat: p.dock.lat, lng: p.dock.lng },
              origin.stopId !== undefined ? String(origin.stopId) : undefined,
              p.dock.id,
              cursor,
              avoidStairs
            );
            if (!w1) continue;
            accessLeg = w1;
            cursor = w1.arrivalTime;
          }

          const bikeLeg = buildBikeStreetLeg({
            id: `bike-direct-${variant}-${p.dock.id}-${d.dock.id}`,
            kind: 'direct',
            variant,
            fromName: p.dock.name,
            toName: d.dock.name,
            pickupDock: p.dock,
            dropoffDock: d.dock,
            departureTime: cursor,
            avoidStairs,
            extraBufferSec,
            extraAdvisory,
          });
          if (!bikeLeg) continue;
          cursor = bikeLeg.arrivalTime;

          let egressLeg: StreetLegSpec | undefined;
          if (d.dist >= 45) {
            const w2 = buildWalkToDock(
              `bike-egr-${variant}-${d.dock.id}`,
              'egress',
              d.dock.name,
              destination.label,
              { lat: d.dock.lat, lng: d.dock.lng },
              destCoord,
              d.dock.id,
              destination.stopId !== undefined ? String(destination.stopId) : undefined,
              cursor,
              avoidStairs
            );
            if (!w2) continue;
            egressLeg = w2;
            cursor = w2.arrivalTime;
          }

          const totalSec = Math.max(120, cursor - departureTimestamp);
          const totalMin = Math.max(2, Math.round(totalSec / 60));
          const walkMin =
            (accessLeg ? Math.round(accessLeg.durationSeconds / 60) : 0) +
            (egressLeg ? Math.round(egressLeg.durationSeconds / 60) : 0);
          const bikeMin = Math.max(2, Math.round(bikeLeg.durationSeconds / 60));

          results.push({
            id: `itinerary-bike-${variant}-${p.dock.id}-${d.dock.id}`,
            profile: 'fastest',
            profiles: ['fastest'],
            paretoTag: variant === 'ebike' ? 'E-Bike' : 'Citi Bike',
            segments: [],
            accessLeg,
            directLeg: bikeLeg,
            egressLeg,
            departureTime: departureTimestamp,
            arrivalTime: cursor,
            durationSeconds: totalSec,
            durationMinutes: totalMin,
            transferCount: 0,
            isDeduped: false,
            totalWalkMinutes: walkMin,
            totalBikeMinutes: bikeMin,
            usesBikeShare: true,
            estimatedCostUsd: bikeLeg.estimatedCostUsd,
            hydrationState: 'heuristic',
          });
          builtAny = true;
        }
        if (builtAny) break;
      }
      if (builtAny) break;
    }
  }

  // 2. Multimodal Bike + Subway Hybrid (>= 2.4 km trip, bike to station dock -> WASM RAPTOR)
  if (directDist >= 2400 && worker && destCandidates.length > 0) {
    const bestPickup = pickupDocks[0];
    const targetDest = destCandidates[0];
    const variant: 'classic' | 'ebike' =
      bestPickup.dock.bikesAvailable > 0 ? 'classic' : 'ebike';

    // Find 1-2 nearest subway hub docks between 700m and 3.8km of pickup dock
    const hubCandidates: Array<{
      dock: BikeDock;
      station: StopItem;
      dockToStopMin: number;
      rideDist: number;
    }> = [];

    for (const dropDock of bikeDocks) {
      if (dropDock.id === bestPickup.dock.id) continue;
      const rideDist = haversineMeters(
        { lat: bestPickup.dock.lat, lng: bestPickup.dock.lng },
        { lat: dropDock.lat, lng: dropDock.lng }
      );
      if (rideDist < 700 || rideDist > 3800) continue;
      if (!evaluateDockGate(bestPickup.dock, dropDock, variant).feasible) continue;

      let bestStation: StopItem | null = null;
      let bestDist = Infinity;
      for (const s of stops) {
        if (s.id === targetDest.stop_id) continue;
        const dStop = haversineMeters(
          { lat: dropDock.lat, lng: dropDock.lng },
          { lat: s.lat, lng: s.lon }
        );
        if (
          dStop <= 280 &&
          dStop < bestDist &&
          !segmentsCrossBarrier(
            { lat: dropDock.lat, lng: dropDock.lng },
            { lat: s.lat, lng: s.lon }
          ).blocked
        ) {
          bestStation = s;
          bestDist = dStop;
        }
      }
      if (bestStation) {
        hubCandidates.push({
          dock: dropDock,
          station: bestStation,
          dockToStopMin: Math.max(1, walkMinutes(bestDist)),
          rideDist,
        });
      }
    }

    hubCandidates.sort((a, b) => a.dockToStopMin - b.dockToStopMin || a.rideDist - b.rideDist);

    let bestHybrid: MultimodalItinerary | null = null;
    for (const hub of hubCandidates.slice(0, 2)) {
      const bikeLeg = buildBikeStreetLeg({
        id: `bike-hyb-${bestPickup.dock.id}-${hub.dock.id}`,
        kind: 'access',
        variant,
        fromName: origin.label,
        toName: `${hub.dock.name} (${hub.station.name})`,
        pickupDock: bestPickup.dock,
        dropoffDock: hub.dock,
        departureTime: departureTimestamp + (bestPickup.dist >= 45 ? Math.round(bestPickup.dist / 1.3) : 0),
        avoidStairs,
        extraBufferSec: hub.dockToStopMin * 60,
      });
      if (!bikeLeg) continue;

      const { fastest } = await executeDualProfileRouting(
        worker,
        toEngineStopId(hub.station.id),
        toEngineStopId(targetDest.stop_id),
        bikeLeg.arrivalTime,
        { baseFlags }
      );
      if (!fastest || fastest.length === 0) continue;

      const lastSeg: RoutingSegment = fastest[fastest.length - 1];
      const dstStop = stopsMap.get(targetDest.stop_id);
      let egressLeg: StreetLegSpec | undefined;
      if (destination.kind !== 'stop' || destination.stopId !== targetDest.stop_id) {
        const wEgr = buildWalkToDock(
          `bike-hyb-egr-${targetDest.stop_id}`,
          'egress',
          dstStop?.name || `Stop ${targetDest.stop_id}`,
          destination.label,
          dstStop
            ? { lat: dstStop.lat, lng: dstStop.lon }
            : destCoord,
          destCoord,
          String(targetDest.stop_id),
          undefined,
          lastSeg.arrival_time,
          avoidStairs
        );
        if (!wEgr) continue;
        egressLeg = wEgr;
      }

      const arr = egressLeg ? egressLeg.arrivalTime : lastSeg.arrival_time;
      const durSec = Math.max(120, arr - departureTimestamp);
      const candidate: MultimodalItinerary = {
        id: `itinerary-bike-hybrid-${hub.dock.id}-${hub.station.id}`,
        profile: 'fastest',
        profiles: ['fastest'],
        paretoTag: 'Citi Bike',
        segments: fastest,
        accessLeg: bikeLeg,
        egressLeg,
        departureTime: departureTimestamp,
        arrivalTime: arr,
        durationSeconds: durSec,
        durationMinutes: Math.max(2, Math.round(durSec / 60)),
        transferCount: Math.max(0, fastest.filter((s) => !s.is_transfer).length - 1),
        isDeduped: false,
        totalWalkMinutes: egressLeg ? Math.round(egressLeg.durationSeconds / 60) : 0,
        totalBikeMinutes: Math.round(bikeLeg.durationSeconds / 60),
        usesBikeShare: true,
        estimatedCostUsd: bikeLeg.estimatedCostUsd,
        hydrationState: 'heuristic',
      };

      if (!bestHybrid || candidate.arrivalTime < bestHybrid.arrivalTime) {
        bestHybrid = candidate;
      }
    }

    if (bestHybrid) {
      results.push(bestHybrid);
    }
  }

  return results;
}
