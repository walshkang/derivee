import type {
  RouteItem,
  RoutePatternEntry,
  StopItem,
} from '../types/routing.ts';
import type {
  LegBoardingCoach,
  MultimodalItinerary,
  StreetLegSpec,
  StreetManeuver,
} from '../types/streetRouting.ts';
import {
  describeItinerary,
  formatHeadsign,
} from './itineraryDisplay.ts';
import { computeHeldRemainingMinutes } from '../routing/routingTrust.ts';
import { getRouteBadge } from './routeBadge.ts';

export interface LiveNavigationLeg {
  id: string;
  kind: 'street' | 'transit' | 'transfer';
  mode: 'walk' | 'bike' | 'ebike' | 'transit';
  fromName: string;
  toName: string;
  boardStopId?: number;
  departureTime: number;
  arrivalTime: number;
  durationMinutes: number;
  distanceMeters?: number;
  routeId?: number | string;
  routeLabel?: string;
  headsign?: string;
  intermediateStopsCount?: number;
  steps: StreetManeuver[];
  advisory?: string;
  hydrationStatus?: StreetLegSpec['hydrationStatus'];
  pickupDock?: StreetLegSpec['pickupDock'];
  dropoffDock?: StreetLegSpec['dropoffDock'];
  estimatedCostUsd?: number;
  boardingCoach?: LegBoardingCoach | null;
}

function streetLegToNavLeg(
  street: StreetLegSpec,
  prefix: 'street' | 'transfer'
): LiveNavigationLeg {
  const durationMinutes = Math.max(1, Math.round(street.durationSeconds / 60));
  const fallbackSteps: StreetManeuver[] =
    street.steps.length > 0
      ? street.steps
      : [
          {
            instruction:
              street.mode === 'walk'
                ? `Walk toward ${street.toName}`
                : `Ride Citi Bike toward ${street.toName}`,
            distanceMeters: street.distanceMeters,
            durationSec: street.durationSeconds,
            coordinate: [street.fromCoord.lng, street.fromCoord.lat],
          },
        ];

  return {
    id: `${prefix}-${street.id}`,
    kind: prefix,
    mode: street.mode,
    fromName: street.fromName,
    toName: street.toName,
    departureTime: street.departureTime,
    arrivalTime: street.arrivalTime,
    durationMinutes,
    distanceMeters: street.distanceMeters,
    steps: fallbackSteps,
    advisory: street.advisory,
    hydrationStatus: street.hydrationStatus,
    pickupDock: street.pickupDock,
    dropoffDock: street.dropoffDock,
    estimatedCostUsd: street.estimatedCostUsd,
  };
}

/**
 * Projects a MultimodalItinerary into chronological steppable legs for Live Go mode.
 */
export function buildLiveNavigationLegs(
  itinerary: MultimodalItinerary,
  stopsMap: Map<number, StopItem>,
  routesMap?: Map<string, RouteItem>,
  patternsMap?: RoutePatternEntry[] | null
): LiveNavigationLeg[] {
  const result: LiveNavigationLeg[] = [];

  if (itinerary.directLeg) {
    result.push(streetLegToNavLeg(itinerary.directLeg, 'street'));
    return result;
  }

  if (itinerary.accessLeg) {
    result.push(streetLegToNavLeg(itinerary.accessLeg, 'street'));
  }

  if (itinerary.segments.length > 0) {
    const legModels = describeItinerary(
      itinerary.segments,
      stopsMap,
      patternsMap ?? undefined
    );

    const transferSegments = itinerary.segments.filter((seg) => seg.is_transfer);
    let transferCursor = 0;

    for (let i = 0; i < legModels.length; i++) {
      const model = legModels[i];
      if (model.kind === 'start' || model.kind === 'arrive') {
        continue;
      }
      if (model.kind === 'connector' || model.kind === 'walk') {
        const matchedSegIdx = itinerary.segments.findIndex(
          (seg, segIdx) =>
            seg.is_transfer &&
            segIdx >= transferCursor &&
            (model.kind !== 'walk' || seg.board_stop_id === model.boardStopId)
        );
        const segIdx = matchedSegIdx !== -1 ? matchedSegIdx : transferCursor;
        transferCursor = Math.max(transferCursor, segIdx + 1);
        const streetTransfer = itinerary.transferStreetLegs?.[segIdx];
        if (streetTransfer) {
          result.push(streetLegToNavLeg(streetTransfer, 'transfer'));
        } else {
          const fromLabel =
            model.kind === 'walk' ? model.boardStopName : model.stationName;
          const toLabel =
            model.kind === 'walk' ? model.exitStopName : model.stationName;
          const dist = model.transferDistanceM || 0;
          const durMin = Math.max(1, model.durationMinutes || 1);
          result.push({
            id: `transfer-inline-${i}`,
            kind: 'transfer',
            mode: 'walk',
            fromName: fromLabel,
            toName: toLabel,
            departureTime:
              model.kind === 'walk'
                ? model.departureTime
                : transferSegments[0]?.departure_time ?? itinerary.departureTime,
            arrivalTime:
              model.kind === 'walk'
                ? model.arrivalTime
                : transferSegments[0]?.arrival_time ?? itinerary.departureTime + durMin * 60,
            durationMinutes: durMin,
            distanceMeters: dist,
            steps: [
              {
                instruction:
                  model.kind === 'connector'
                    ? model.text
                    : `Transfer walk from ${fromLabel} to ${toLabel}`,
                distanceMeters: dist,
                durationSec: durMin * 60,
                coordinate: [0, 0],
              },
            ],
          });
        }
        continue;
      }

      // Transit ride leg
      const badge = getRouteBadge(model.routeId, routesMap);
      const legCoach = itinerary.boardingCoachByLegIndex?.[model.legIndex] ?? null;
      const headsign = formatHeadsign(model.headsign, model.exitStopName);
      result.push({
        id: `transit-${model.legIndex}-${model.boardStopId}-${model.exitStopId}`,
        kind: 'transit',
        mode: 'transit',
        fromName: model.boardStopName,
        toName: model.exitStopName,
        boardStopId: model.boardStopId,
        departureTime: model.departureTime,
        arrivalTime: model.arrivalTime,
        durationMinutes: Math.max(1, model.durationMinutes),
        routeId: model.routeId,
        routeLabel: badge?.label,
        headsign,
        intermediateStopsCount: model.intermediateStopsCount,
        steps: [
          {
            instruction: `Board ${badge?.label ? `${badge.label} ` : ''}to ${model.exitStopName}`,
            distanceMeters: 0,
            durationSec: Math.max(60, model.durationSeconds),
            coordinate: [0, 0],
          },
        ],
        boardingCoach: legCoach,
      });
    }
  }

  if (itinerary.egressLeg) {
    result.push(streetLegToNavLeg(itinerary.egressLeg, 'street'));
  }

  return result;
}

export function computeNextLiveStep(
  legs: LiveNavigationLeg[],
  legIndex: number,
  stepIndex: number
): { legIndex: number; stepIndex: number } {
  const active = legs[legIndex];
  if (!active) return { legIndex: 0, stepIndex: 0 };
  if (stepIndex < active.steps.length - 1) {
    return { legIndex, stepIndex: stepIndex + 1 };
  }
  if (legIndex < legs.length - 1) {
    return { legIndex: legIndex + 1, stepIndex: 0 };
  }
  return { legIndex, stepIndex };
}

export function computePrevLiveStep(
  legs: LiveNavigationLeg[],
  legIndex: number,
  stepIndex: number
): { legIndex: number; stepIndex: number } {
  if (stepIndex > 0) {
    return { legIndex, stepIndex: stepIndex - 1 };
  }
  if (legIndex > 0) {
    const prevLeg = legs[legIndex - 1];
    return {
      legIndex: legIndex - 1,
      stepIndex: Math.max(0, (prevLeg?.steps.length ?? 1) - 1),
    };
  }
  return { legIndex: 0, stepIndex: 0 };
}

export function formatTurnDistance(meters: number | undefined): string {
  if (!meters || meters <= 0) return '—';
  if (meters >= 1000) {
    return `${(meters / 1609.34).toFixed(1)} mi`;
  }
  return `${Math.round(meters)} m`;
}

export function getLiveRemainingMinutes(
  arrivalTimeSec: number,
  departureTimeSec: number,
  nowEpochSec: number,
  fallbackDurationMinutes: number
): number {
  return computeHeldRemainingMinutes(
    arrivalTimeSec,
    departureTimeSec,
    nowEpochSec,
    fallbackDurationMinutes
  );
}

/**
 * Compute whole-minute wait time between consecutive Live Go legs (returns null when < 1m or invalid).
 */
export function computeLegWaitMinutes(
  prevLeg: Pick<LiveNavigationLeg, 'arrivalTime'>,
  nextLeg: Pick<LiveNavigationLeg, 'departureTime'>
): number | null {
  let diffSec = nextLeg.departureTime - prevLeg.arrivalTime;
  const isEpoch = prevLeg.arrivalTime > 1_000_000_000;
  if (!isEpoch && diffSec < -12 * 3600) {
    diffSec += 24 * 3600;
  }
  const waitMin = Math.round(diffSec / 60);
  if (waitMin < 1 || waitMin > 120) return null;
  return waitMin;
}
