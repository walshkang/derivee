import { Fragment } from 'preact';
import { useEffect, useMemo, useState } from 'preact/hooks';
import type { RouteItem, RoutePatternEntry, StopItem } from '../types/routing';
import type { MultimodalItinerary } from '../types/streetRouting';
import {
  buildLiveNavigationLegs,
  computeLegWaitMinutes,
  computeNextLiveStep,
  computePrevLiveStep,
  formatTurnDistance,
  getLiveRemainingMinutes,
} from '../utils/liveNavigation';
import { getRouteBadge } from '../utils/routeBadge';
import { formatClockTime } from '../utils/routeComparison';

export interface LiveGoViewProps {
  itinerary: MultimodalItinerary;
  originName: string;
  destinationName: string;
  stopsMap: Map<number, StopItem>;
  routesMap?: Map<string, RouteItem>;
  patternsMap?: RoutePatternEntry[] | null;
  isOffline?: boolean;
  onEndTrip: () => void;
  onInspectStation?: (station: { id: string; name: string }) => void;
}

export function LiveGoView({
  itinerary,
  originName,
  destinationName,
  stopsMap,
  routesMap,
  patternsMap,
  isOffline = false,
  onEndTrip,
  onInspectStation,
}: LiveGoViewProps) {
  const legs = useMemo(
    () => buildLiveNavigationLegs(itinerary, stopsMap, routesMap, patternsMap),
    [itinerary, stopsMap, routesMap, patternsMap]
  );

  const [cursor, setCursor] = useState<{ legIndex: number; stepIndex: number }>({
    legIndex: 0,
    stepIndex: 0,
  });
  const [showAllTurns, setShowAllTurns] = useState(false);

  useEffect(() => {
    setCursor({ legIndex: 0, stepIndex: 0 });
    setShowAllTurns(false);
  }, [itinerary.id]);

  const activeLeg = legs[cursor.legIndex] ?? legs[0] ?? null;
  if (!activeLeg) {
    return null;
  }

  const activeStep = activeLeg.steps[cursor.stepIndex] ?? activeLeg.steps[0] ?? null;
  const isTransitLeg = activeLeg.kind === 'transit';
  const routeBadge = isTransitLeg ? getRouteBadge(activeLeg.routeId, routesMap) : null;
  const remainingMinutes = getLiveRemainingMinutes(
    itinerary.arrivalTime,
    itinerary.departureTime,
    Math.floor(Date.now() / 1000),
    itinerary.durationMinutes
  );

  const isFirstStep = cursor.legIndex === 0 && cursor.stepIndex === 0;
  const isLastStep =
    cursor.legIndex >= legs.length - 1 &&
    (activeLeg.steps.length <= 1 || cursor.stepIndex >= activeLeg.steps.length - 1);

  const stepEyebrow = `LEG ${cursor.legIndex + 1}/${legs.length}`;

  const modeTitle =
    activeLeg.mode === 'walk'
      ? activeLeg.kind === 'transfer'
        ? 'Transfer Walk'
        : 'Walk'
      : activeLeg.mode === 'bike'
        ? 'Citi Bike Classic'
        : activeLeg.mode === 'ebike'
          ? 'Citi Bike E-Bike'
          : `Board ${routeBadge?.label ?? 'Transit'}`;

  const boardGtfsId =
    activeLeg.boardStopId !== undefined
      ? stopsMap.get(activeLeg.boardStopId)?.gtfs_id
      : undefined;

  return (
    <div class="live-go-view" data-testid="live-go-view">
      {/* Sticky Summary Header */}
      <div class="live-go-header">
        <div class="live-go-header-info">
          <div class="live-go-eta-row">
            <span class="live-go-remaining">{remainingMinutes} min</span>
            <span class="live-go-eta">ETA {formatClockTime(itinerary.arrivalTime)}</span>
          </div>
          <p class="live-go-route-summary">
            {originName} → {destinationName}
          </p>
        </div>
        <button
          type="button"
          class="live-go-end-btn"
          aria-label="End live trip"
          onClick={onEndTrip}
        >
          ✕ End Trip
        </button>
      </div>

      {/* Active Guidance Card */}
      <div class="live-go-active-card">
        <div class="live-go-active-top">
          <div class="live-go-active-left">
            <div class="live-go-mode-badge">
              {routeBadge ? (
                <span
                  class={`route-pill-badge ${routeBadge.isFallback ? 'route-pill-fallback' : ''}`}
                  style={{
                    backgroundColor: routeBadge.backgroundColor,
                    color: routeBadge.textColor,
                  }}
                  data-route-id={String(routeBadge.label)}
                >
                  {routeBadge.label}
                </span>
              ) : (
                <span class="live-go-street-icon" aria-hidden="true">
                  {activeLeg.mode === 'ebike' ? '⚡' : activeLeg.mode === 'bike' ? '🚲' : '🚶'}
                </span>
              )}
            </div>

            <div class="live-go-active-copy">
              <p class="live-go-eyebrow">
                {stepEyebrow} · {modeTitle}
              </p>
              <h3 class="live-go-instruction">
                {isTransitLeg
                  ? `${activeLeg.fromName} → ${activeLeg.toName}`
                  : activeStep?.instruction ?? `Continue to ${activeLeg.toName}`}
              </h3>
              <p class="live-go-meta">
                {isTransitLeg ? (
                  <>
                    {activeLeg.headsign ? `Toward ${activeLeg.headsign}` : 'Transit leg'}
                    {activeLeg.intermediateStopsCount !== undefined &&
                      activeLeg.intermediateStopsCount > 0 &&
                      ` · ${activeLeg.intermediateStopsCount} intermediate stops`}
                  </>
                ) : (
                  <>
                    {formatTurnDistance(activeStep?.distanceMeters ?? activeLeg.distanceMeters)} ·{' '}
                    {activeLeg.durationMinutes} min
                    {activeLeg.estimatedCostUsd !== undefined &&
                      activeLeg.mode !== 'walk' &&
                      ` · ~$${activeLeg.estimatedCostUsd.toFixed(2)}`}
                  </>
                )}
              </p>
            </div>
          </div>

          <div class="live-go-active-right">
            <span class="live-go-leg-mins">{activeLeg.durationMinutes}m</span>
            <span class="live-go-leg-clock">{formatClockTime(activeLeg.arrivalTime)}</span>
          </div>
        </div>

        {/* Boarding Coach Guidance */}
        {isTransitLeg && activeLeg.boardingCoach && (
          <div class="live-go-subcard boarding-coach-headline">
            <div>
              <strong>
                Board {activeLeg.boardingCoach.carLabel} ({activeLeg.boardingCoach.carRange})
              </strong>
            </div>
            {(activeLeg.boardingCoach.bestExitLabel || activeLeg.boardingCoach.transferNote) && (
              <div class="boarding-coach-meta-note">
                {activeLeg.boardingCoach.bestExitLabel
                  ? `Best exit: ${activeLeg.boardingCoach.bestExitLabel}`
                  : activeLeg.boardingCoach.transferNote}
              </div>
            )}
          </div>
        )}

        {/* Bike Share Pickup / Dropoff Docks */}
        {(activeLeg.mode === 'bike' || activeLeg.mode === 'ebike') &&
          activeLeg.pickupDock &&
          activeLeg.dropoffDock && (
            <div class="live-go-subcard live-go-dock-info">
              <div>
                Unlock at <strong>{activeLeg.pickupDock.name}</strong> ·{' '}
                {activeLeg.pickupDock.bikes} classic, {activeLeg.pickupDock.ebikes} e-bike
              </div>
              <div>
                Dock at <strong>{activeLeg.dropoffDock.name}</strong> ·{' '}
                {activeLeg.dropoffDock.docks} open docks
              </div>
            </div>
          )}

        {/* Advisories & Offline Notice */}
        {(activeLeg.advisory ||
          (!isTransitLeg && (isOffline || activeLeg.hydrationStatus === 'offline'))) && (
          <div class="live-go-subcard live-go-advisories">
            {activeLeg.advisory && <p class="live-go-advisory-warn">⚠ {activeLeg.advisory}</p>}
            {!isTransitLeg && (isOffline || activeLeg.hydrationStatus === 'offline') && (
              <p class="live-go-advisory-note">
                Estimated street route (offline)
              </p>
            )}
          </div>
        )}

        {/* Expandable Turn-by-Turn Street Maneuvers */}
        {!isTransitLeg && activeLeg.steps.length > 1 && (
          <div class="live-go-turns-section">
            <button
              type="button"
              class="street-steps-toggle"
              aria-expanded={showAllTurns}
              onClick={() => setShowAllTurns((v) => !v)}
            >
              <span>All {activeLeg.steps.length} street turns</span>
              <span>{showAllTurns ? '▲' : '▼'}</span>
            </button>
            {showAllTurns && (
              <ol class="street-steps-list">
                {activeLeg.steps.map((st, idx) => (
                  <li
                    key={`${st.instruction}-${idx}`}
                    class={`street-step-row ${
                      idx === cursor.stepIndex ? 'live-go-turn-current' : ''
                    }`}
                  >
                    <span>{st.instruction}</span>
                    <span class="street-step-dist">{formatTurnDistance(st.distanceMeters)}</span>
                  </li>
                ))}
              </ol>
            )}
          </div>
        )}

        {/* Station Live Departures Jump */}
        {isTransitLeg && boardGtfsId && onInspectStation && (
          <div class="live-go-station-jump">
            <button
              type="button"
              class="live-go-station-link"
              onClick={() =>
                onInspectStation({
                  id: boardGtfsId,
                  name: activeLeg.fromName,
                })
              }
            >
              Station departures: {activeLeg.fromName}
            </button>
          </div>
        )}
      </div>

      {/* Horizontal Leg Switcher Rail */}
      <div class="live-go-leg-rail" role="navigation" aria-label="Trip legs">
        {legs.map((leg, idx) => {
          const isCurrent = idx === cursor.legIndex;
          const badge = leg.kind === 'transit' ? getRouteBadge(leg.routeId, routesMap) : null;
          const nextLeg = idx + 1 < legs.length ? legs[idx + 1] : null;
          const waitMin = nextLeg ? computeLegWaitMinutes(leg, nextLeg) : null;
          return (
            <Fragment key={leg.id}>
              <button
                type="button"
                class={`live-go-leg-chip ${isCurrent ? 'active' : ''}`}
                aria-current={isCurrent ? 'step' : undefined}
                onClick={() => setCursor({ legIndex: idx, stepIndex: 0 })}
              >
                <span>
                  {leg.mode === 'walk'
                    ? `Walk ${leg.durationMinutes}m`
                    : leg.mode === 'bike'
                      ? `Bike ${leg.durationMinutes}m`
                      : leg.mode === 'ebike'
                        ? `E-Bike ${leg.durationMinutes}m`
                        : `${badge?.label ?? 'Transit'} · ${leg.durationMinutes}m`}
                </span>
              </button>
              {waitMin !== null && (
                <span class="live-go-wait-pill">
                  +{waitMin}m wait
                </span>
              )}
            </Fragment>
          );
        })}
      </div>

      {/* Prev / Next Step Focus Controls */}
      <div class="live-go-controls">
        <button
          type="button"
          class="live-go-ctrl-btn"
          disabled={isFirstStep}
          onClick={() =>
            setCursor((prev) => computePrevLiveStep(legs, prev.legIndex, prev.stepIndex))
          }
        >
          ‹ Prev Step
        </button>
        <button
          type="button"
          class="live-go-ctrl-btn live-go-ctrl-primary"
          disabled={isLastStep}
          onClick={() =>
            setCursor((prev) => computeNextLiveStep(legs, prev.legIndex, prev.stepIndex))
          }
        >
          {isLastStep ? 'Arrived' : 'Next Step ›'}
        </button>
      </div>
    </div>
  );
}
