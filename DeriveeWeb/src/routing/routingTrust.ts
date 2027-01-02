import type { MultimodalItinerary, MultimodalParetoTag } from '../types/streetRouting.ts';

/**
 * Pure routing trust invariants ported from Vneon (ADR-007, ADR-008, catchable trips,
 * and unique 'Fastest' vs 'Fastest transit' Pareto tagging), adapted to DeriveeWeb's
 * canonical units: seconds since midnight / epoch seconds and durable `gtfs_id` keys.
 */

export interface StableSelectionIntent {
  prevId: string | null;
  prevSignature: string | null;
  prevSummaryKey?: string | null;
}

export interface StableSelectionResult {
  selected: MultimodalItinerary | null;
  didFallback: boolean;
  notice: string | null;
}

function stopIdentityKey(
  stopNum: number | undefined,
  stopNumToGtfsId?: Map<number, string>
): string {
  if (stopNum === undefined) return '';
  return stopNumToGtfsId?.get(stopNum) ?? String(stopNum);
}

/**
 * Time-independent corridor identity that survives minute rollovers and minor ETA updates.
 * Uses durable `StopItem.gtfs_id` when `stopNumToGtfsId` is provided.
 */
export function getItineraryCorridorSignature(
  itinerary: MultimodalItinerary,
  stopNumToGtfsId?: Map<number, string>
): string {
  const parts: string[] = [];

  if (itinerary.directLeg) {
    const leg = itinerary.directLeg;
    const fromKey = leg.pickupDock?.id ?? leg.fromSnapId ?? '';
    const toKey = leg.dropoffDock?.id ?? leg.toSnapId ?? '';
    parts.push(`direct:${leg.mode}:${leg.bikeVariant ?? ''}:${fromKey}-${toKey}`);
    return parts.join('|');
  }

  if (itinerary.accessLeg) {
    const leg = itinerary.accessLeg;
    const fromKey = leg.pickupDock?.id ?? '';
    const toKey = leg.dropoffDock?.id ?? leg.toSnapId ?? '';
    parts.push(`access:${leg.mode}:${leg.bikeVariant ?? ''}:${fromKey}-${toKey}`);
  }

  for (const seg of itinerary.segments) {
    if (seg.is_transfer) continue;
    const fromKey = stopIdentityKey(seg.board_stop_id, stopNumToGtfsId);
    const toKey = stopIdentityKey(seg.exit_stop_id, stopNumToGtfsId);
    parts.push(`transit:${seg.route_id}:${fromKey}-${toKey}`);
  }

  if (itinerary.egressLeg) {
    const leg = itinerary.egressLeg;
    const fromKey = leg.pickupDock?.id ?? leg.fromSnapId ?? '';
    const toKey = leg.dropoffDock?.id ?? '';
    parts.push(`egress:${leg.mode}:${leg.bikeVariant ?? ''}:${fromKey}-${toKey}`);
  }

  return parts.join('|');
}

export function getItinerarySummaryKey(
  itinerary: MultimodalItinerary,
  stopNumToGtfsId?: Map<number, string>
): string {
  const transitRoutes = itinerary.segments
    .filter((s) => !s.is_transfer)
    .map((s) => `${s.route_id}`)
    .join('>');
  const modeKey = itinerary.directLeg
    ? `direct:${itinerary.directLeg.mode}`
    : itinerary.usesBikeShare
      ? `bike:${transitRoutes}`
      : `transit:${transitRoutes || getItineraryCorridorSignature(itinerary, stopNumToGtfsId)}`;
  return `${modeKey}::${itinerary.transferCount}`;
}

/**
 * ADR-007: Keep the user's selected route locked across minute rollovers and live hydration.
 * Only falls back to `itineraries[0]` (with an honest notice) if the corridor genuinely vanishes.
 */
export function resolveStableItinerarySelection(
  itineraries: MultimodalItinerary[],
  prevId: string | null,
  prevSignature: string | null,
  prevSummaryKey: string | null = null,
  stopNumToGtfsId?: Map<number, string>
): StableSelectionResult {
  if (itineraries.length === 0) {
    return { selected: null, didFallback: false, notice: null };
  }
  if (prevId) {
    const exact = itineraries.find((i) => i.id === prevId);
    if (exact) return { selected: exact, didFallback: false, notice: null };
  }
  if (prevSignature) {
    const bySig = itineraries.find(
      (i) => getItineraryCorridorSignature(i, stopNumToGtfsId) === prevSignature
    );
    if (bySig) return { selected: bySig, didFallback: false, notice: null };
  }
  if (prevSummaryKey) {
    const bySummary = itineraries.find(
      (i) => getItinerarySummaryKey(i, stopNumToGtfsId) === prevSummaryKey
    );
    if (bySummary) return { selected: bySummary, didFallback: false, notice: null };
  }
  if (!prevId && !prevSignature && !prevSummaryKey) {
    return { selected: itineraries[0], didFallback: false, notice: null };
  }
  return {
    selected: itineraries[0],
    didFallback: true,
    notice: 'Your previous route is no longer available — switched to the best current option.',
  };
}

function hasTransitLeg(itinerary: MultimodalItinerary): boolean {
  return itinerary.segments.some((s) => !s.is_transfer);
}

/**
 * Assign at most one unique `'Fastest'` tag strictly on the shortest overall itinerary.
 * If a non-transit option (walk/bike) wins overall `'Fastest'`, label the shortest
 * transit-bearing itinerary `'Fastest transit'`.
 */
export function assignParetoTags(
  itineraries: MultimodalItinerary[]
): MultimodalItinerary[] {
  if (itineraries.length === 0) return [];

  const durationOf = (it: MultimodalItinerary): number =>
    Number.isFinite(it.durationSeconds) && it.durationSeconds > 0
      ? it.durationSeconds
      : Math.max(0, it.arrivalTime - it.departureTime);

  const byFastest = [...itineraries].sort(
    (a, b) =>
      durationOf(a) - durationOf(b) ||
      a.arrivalTime - b.arrivalTime ||
      a.transferCount - b.transferCount
  );

  const overallFastest = byFastest[0];
  const minOverallSec = durationOf(overallFastest);
  const fastestTransit = byFastest.find((it) => hasTransitLeg(it)) ?? null;
  const bikeOrWalkWon = !hasTransitLeg(overallFastest);

  return itineraries.map((itin) => {
    let paretoTag: MultimodalParetoTag | undefined = itin.paretoTag;

    if (itin.id === overallFastest.id) {
      paretoTag = 'Fastest';
    } else if (
      bikeOrWalkWon &&
      fastestTransit &&
      itin.id === fastestTransit.id &&
      durationOf(itin) > minOverallSec
    ) {
      paretoTag = 'Fastest transit';
    } else if (paretoTag === 'Fastest' || paretoTag === 'Fastest transit') {
      paretoTag = undefined;
    }

    if (paretoTag === itin.paretoTag) return itin;
    return { ...itin, paretoTag };
  });
}

export interface CatchableTripCandidate {
  stationExpectedSec: number;
}

const CATCH_GRACE_SEC = 30;
const HALF_DAY_SEC = 12 * 3600;
const FULL_DAY_SEC = 24 * 3600;

/**
 * Filter live approaching departures to trips the rider can physically catch
 * given their earliest boarding timestamp in seconds (handles midnight wrap).
 */
export function selectCatchableApproachingTrips<T extends CatchableTripCandidate>(
  trips: T[],
  earliestBoardSec: number,
  missedShiftIndex = 0
): { current: T | null; next: T | null } {
  if (trips.length === 0) {
    return { current: null, next: null };
  }
  const isEpoch = earliestBoardSec > 1_000_000_000;
  const catchable = trips.filter((t) => {
    let diff = t.stationExpectedSec - earliestBoardSec;
    if (!isEpoch) {
      if (diff < -HALF_DAY_SEC) diff += FULL_DAY_SEC;
      if (diff > HALF_DAY_SEC) diff -= FULL_DAY_SEC;
    }
    return diff >= -CATCH_GRACE_SEC;
  });
  if (catchable.length === 0) {
    return { current: null, next: null };
  }
  const idx = Math.min(Math.max(0, missedShiftIndex), catchable.length - 1);
  return {
    current: catchable[idx] ?? null,
    next: catchable[idx + 1] ?? null,
  };
}

/**
 * ADR-008: Shared minute-flooring rule in seconds.
 * Holds `remainingMin` at `expectedDurationMin` while `Math.floor(nowSec / 60) <= Math.floor(departureTimeSec / 60)`
 * so entering Live Go mid-minute never drops the displayed countdown by 1 minute prematurely.
 */
export function computeHeldRemainingMinutes(
  arrivalTimeSec: number,
  departureTimeSec: number,
  nowSec: number,
  fallbackDurationMinutes: number
): number {
  const isEpoch = arrivalTimeSec > 1_000_000_000;
  let plannedSec = arrivalTimeSec - departureTimeSec;
  if (!isEpoch && plannedSec < -HALF_DAY_SEC) {
    plannedSec += FULL_DAY_SEC;
  }
  const plannedMin = Math.max(
    1,
    Math.round(plannedSec / 60) || fallbackDurationMinutes || 1
  );

  const isSameScale = isEpoch ? nowSec > 1_000_000_000 : nowSec <= 1_000_000_000;

  if (isSameScale) {
    if (Math.floor(nowSec / 60) <= Math.floor(departureTimeSec / 60)) {
      return plannedMin;
    }
    let remainingSec = arrivalTimeSec - nowSec;
    if (!isEpoch && remainingSec < -HALF_DAY_SEC) remainingSec += FULL_DAY_SEC;
    const diffMin = Math.round(remainingSec / 60);
    if (diffMin > 0 && diffMin <= 360) return diffMin;
  }

  return plannedMin;
}
