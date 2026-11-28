/**
 * LegDetailView.tsx
 * Detail drill-in view for transit ride legs (Wave T2).
 *
 * Implements:
 * 1. Headsign-first destination header ("To [Terminal]" - design.md PB.5).
 * 2. Route badge pill in official MTA color with zero internal ID leaks (FC-2).
 * 3. Stop ladder with scheduled times from pack stop_times / timetable.
 * 4. Boarding and alighting stops emphasized.
 * 5. Complete state coverage: loading, loaded, empty (graceful fallback), error/retry.
 * 6. Live times (stretch): probes /api/realtime/arrivals; degrades cleanly on 503 kv_not_configured.
 */

import { useState, useEffect } from 'preact/hooks';
import type { RouteItem, StopItem } from '../types/routing.ts';
import type { EquipmentOutage, LegBoardingCoach, StreetLegSpec } from '../types/streetRouting.ts';
import { findOutagesForStop } from '../routing/accessibility.ts';
import {
  type TransitLegDisplay,
  type LiveArrivalMatch,
  formatHeadsign,
  matchLiveArrival,
} from '../utils/itineraryDisplay.ts';
import { formatClockTime } from '../utils/routeComparison.ts';
import { getRouteBadge } from '../utils/routeBadge.ts';

export interface LegDetailViewProps {
  leg?: TransitLegDisplay | null;
  streetLeg?: StreetLegSpec | null;
  boardingCoach?: LegBoardingCoach | null;
  routesMap?: Map<string, RouteItem>;
  stopsMap?: Map<number, StopItem>;
  outages?: EquipmentOutage[];
  onBack: () => void;
  isLoading?: boolean;
  error?: string | null;
  onRetry?: () => void;
}

export function LegDetailView({
  leg,
  streetLeg,
  boardingCoach = null,
  routesMap,
  stopsMap,
  outages = [],
  onBack,
  isLoading = false,
  error = null,
  onRetry,
}: LegDetailViewProps) {
  const [liveArrival, setLiveArrival] = useState<LiveArrivalMatch | null>(null);
  const [showSteps, setShowSteps] = useState<boolean>(false);
  const routeBadge = leg ? getRouteBadge(leg.routeId, routesMap) : null;
  const routeColor = routeBadge?.backgroundColor || '#38bdf8';

  // Live Times Probe (Stretch Goal - M7a /api/realtime/arrivals)
  // Gracefully handles 503 kv_not_configured without showing errors to user
  useEffect(() => {
    let isCancelled = false;

    if (!leg || leg.boardStopId == null) return;

    const probeLiveTimes = async () => {
      const gtfsId = stopsMap?.get(leg.boardStopId)?.gtfs_id;
      if (!gtfsId) return;

      const routeParamVal = routeBadge?.label || (leg.routeId != null ? String(leg.routeId).trim() : '');
      const routeQuery = routeParamVal ? `&route_id=${encodeURIComponent(routeParamVal)}` : '';
      const endpoint = `/api/realtime/arrivals?stop_id=${gtfsId}${routeQuery}`;

      try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 2000);

        console.log(`[Realtime] Probing arrivals: stop_id=${leg.boardStopId} route_id=${routeParamVal || 'none'}`);
        const res = await fetch(endpoint, {
          signal: controller.signal,
        });
        clearTimeout(timeoutId);

        if (!res.ok) {
          console.log(`[Realtime] stop_id=${leg.boardStopId} route_id=${routeParamVal || 'none'} fetch status=${res.status} (degraded to scheduled)`);
          return;
        }

        const data = await res.json();
        if (isCancelled) return;

        if (!data || !Array.isArray(data.arrivals)) {
          console.log(`[Realtime] stop_id=${leg.boardStopId} route_id=${routeParamVal || 'none'} fetch status=${res.status} unexpected data shape:`, data);
          return;
        }

        const match = matchLiveArrival(data.arrivals, routeBadge?.label || routeParamVal);
        console.log(`[Realtime] stop_id=${leg.boardStopId} route_id=${routeParamVal || 'none'} fetch status=${res.status} arrivals matched=${data.arrivals.length} (matched=${Boolean(match)}, minutesAway=${match?.minutesAway})`);

        if (match) {
          setLiveArrival(match);
        }
      } catch (err: any) {
        console.log(`[Realtime] stop_id=${leg.boardStopId} route_id=${routeParamVal || 'none'} fetch status=error (${err?.message || err}) (degraded to scheduled)`);
      }
    };

    probeLiveTimes();

    return () => {
      isCancelled = true;
    };
  }, [leg?.boardStopId, leg?.routeId, routeBadge?.label]);

  // Street / Citi Bike Mode with Compact Expandable Steps Accordion (Wave M-S2)
  if (streetLeg) {
    const durMin = Math.max(1, Math.round(streetLeg.durationSeconds / 60));
    const modeTitle =
      streetLeg.mode === 'ebike'
        ? 'Citi Bike E-Bike'
        : streetLeg.mode === 'bike'
          ? 'Citi Bike'
          : 'Walk';
    const providerLabel =
      streetLeg.hydrationStatus === 'snapped' ? 'Street-snapped' : 'Offline NYC Grid';

    return (
      <div class="leg-detail-container" role="region" aria-label="Street leg details">
        <div class="leg-detail-header">
          <button
            type="button"
            class="leg-detail-back-btn"
            onClick={onBack}
            aria-label="Back to routes"
          >
            <span class="back-arrow" aria-hidden="true">←</span>
            <span>Back to routes</span>
          </button>

          <div class="leg-detail-title-row">
            <span class="profile-badge badge-multimodal">{modeTitle}</span>
            <h3 class="leg-detail-headsign">To {streetLeg.toName}</h3>
          </div>

          <div class="leg-detail-glance">
            <span class="glance-duration">{durMin} min</span>
            <span class="glance-dot">•</span>
            <span>{streetLeg.distanceMeters} m</span>
            <span class="glance-dot">•</span>
            <span class="glance-time-range">
              {formatClockTime(streetLeg.departureTime)} – {formatClockTime(streetLeg.arrivalTime)}
            </span>
            <span class="glance-dot">•</span>
            <span class={`time-source-badge ${streetLeg.hydrationStatus === 'snapped' ? 'badge-live' : 'badge-scheduled'}`}>
              {providerLabel}
            </span>
          </div>

          {streetLeg.pickupDock && streetLeg.dropoffDock && (
            <div class="leg-detail-glance" style={{ marginTop: '6px' }}>
              <span>
                Pickup {streetLeg.pickupDock.name}: {streetLeg.pickupDock.bikes} classic · {streetLeg.pickupDock.ebikes} e-bike
              </span>
              <span class="glance-dot">•</span>
              <span>
                Dropoff {streetLeg.dropoffDock.name}: {streetLeg.dropoffDock.docks} docks
              </span>
              {streetLeg.estimatedCostUsd !== undefined && (
                <>
                  <span class="glance-dot">•</span>
                  <span>
                    {streetLeg.estimatedCostUsd === 0
                      ? '$0 member'
                      : `~$${streetLeg.estimatedCostUsd.toFixed(2)} member`}
                  </span>
                </>
              )}
            </div>
          )}

          {streetLeg.advisory && (
            <div class="resnapped-note-banner">{streetLeg.advisory}</div>
          )}
        </div>

        <div class="street-steps-accordion">
          <button
            type="button"
            class="street-steps-toggle"
            aria-expanded={showSteps}
            onClick={() => setShowSteps((prev) => !prev)}
          >
            <span>Turn-by-Turn Steps ({streetLeg.steps.length})</span>
            <span>{showSteps ? '▲' : '▼'}</span>
          </button>

          {showSteps && (
            <div class="street-steps-list" role="list" aria-label="Turn-by-turn street steps">
              {streetLeg.steps.length === 0 ? (
                <div class="street-step-row">
                  <span>Continue {streetLeg.distanceMeters} m directly to {streetLeg.toName}</span>
                </div>
              ) : (
                streetLeg.steps.map((step, idx) => (
                  <div key={idx} class="street-step-row" role="listitem">
                    <span>
                      {idx + 1}. {step.instruction}
                      {step.streetName && !step.instruction.includes(step.streetName)
                        ? ` (${step.streetName})`
                        : ''}
                    </span>
                    <span class="street-step-dist">{step.distanceMeters} m</span>
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      </div>
    );
  }

  if (!leg) {
    return null;
  }

  const headsignTitle = formatHeadsign(leg.headsign, leg.exitStopName);
  const stops = leg.stops ?? [];
  const hasStops = stops.length > 0;

  // 1. Loading State
  if (isLoading) {
    return (
      <div class="leg-detail-container" role="region" aria-label="Loading leg details">
        <div class="leg-detail-header">
          <button
            type="button"
            class="leg-detail-back-btn"
            onClick={onBack}
            aria-label="Back to routes"
          >
            <span class="back-arrow" aria-hidden="true">←</span>
            <span>Back to routes</span>
          </button>
        </div>
        <div class="leg-detail-loading" role="status" aria-label="Resolving route shape and stops...">
          <div class="skeleton-line shimmer" style={{ width: '40%', height: '22px', marginBottom: '14px' }} />
          <div class="skeleton-line shimmer" style={{ width: '60%', height: '14px', marginBottom: '24px' }} />
          <div class="skeleton-legs">
            <div class="skeleton-leg-row">
              <span class="skeleton-marker shimmer" />
              <span class="skeleton-line skeleton-station shimmer" />
              <span class="skeleton-line skeleton-time shimmer" />
            </div>
            <div class="skeleton-connector-line shimmer" />
            <div class="skeleton-leg-row">
              <span class="skeleton-marker shimmer" />
              <span class="skeleton-line skeleton-station shimmer" />
              <span class="skeleton-line skeleton-time shimmer" />
            </div>
          </div>
        </div>
      </div>
    );
  }

  // 2. Error State
  if (error) {
    return (
      <div class="leg-detail-container" role="region" aria-label="Leg detail error">
        <div class="leg-detail-header">
          <button
            type="button"
            class="leg-detail-back-btn"
            onClick={onBack}
            aria-label="Back to routes"
          >
            <span class="back-arrow" aria-hidden="true">←</span>
            <span>Back to routes</span>
          </button>
        </div>
        <div class="leg-detail-error" role="alert">
          <div class="error-icon-slot" aria-hidden="true">
            <svg viewBox="0 0 20 20" width="18" height="18" fill="currentColor">
              <path fill-rule="evenodd" d="M8.257 3.099c.765-1.36 2.722-1.36 3.486 0l5.58 9.92c.75 1.334-.213 2.98-1.742 2.98H4.42c-1.53 0-2.493-1.646-1.743-2.98l5.58-9.92zM11 13a1 1 0 11-2 0 1 1 0 012 0zm-1-8a1 1 0 00-1 1v3a1 1 0 002 0V6a1 1 0 00-1-1z" clip-rule="evenodd" />
            </svg>
          </div>
          <span class="error-title">Unable to display leg details</span>
          <span class="error-description">{error}</span>
          {onRetry && (
            <button type="button" class="leg-detail-retry-btn" onClick={onRetry}>
              Retry
            </button>
          )}
        </div>
      </div>
    );
  }

  // 3. Loaded State with Stop Ladder (or Empty Fallback)
  return (
    <div class="leg-detail-container" role="region" aria-label="Leg details">
      {/* Detail Header */}
      <div class="leg-detail-header">
        <button
          type="button"
          class="leg-detail-back-btn"
          onClick={onBack}
          aria-label="Back to routes"
        >
          <span class="back-arrow" aria-hidden="true">←</span>
          <span>Back to routes</span>
        </button>

        <div class="leg-detail-title-row">
          {routeBadge ? (
            <span
              class={`route-pill-badge leg-detail-route-badge ${routeBadge.isFallback ? 'route-pill-fallback' : ''}`}
              style={{
                backgroundColor: routeBadge.backgroundColor,
                color: routeBadge.textColor,
              }}
              data-route-id={String(routeBadge.label)}
              aria-label={`Line ${routeBadge.label}`}
            >
              {routeBadge.label}
            </span>
          ) : null}
          <h3 class="leg-detail-headsign">{headsignTitle}</h3>
        </div>

        {/* Glance Metrics */}
        <div class="leg-detail-glance">
          <span class="glance-duration">
            {leg.durationMinutes > 0 ? `${leg.durationMinutes} min` : '< 1 min'}
          </span>
          <span class="glance-dot">•</span>
          <span class="glance-time-range">
            {formatClockTime(leg.departureTime)} – {formatClockTime(leg.arrivalTime)}
          </span>
          <span class="glance-dot">•</span>
          <span class={`time-source-badge ${liveArrival ? 'badge-live' : 'badge-scheduled'}`}>
            {liveArrival ? 'Live' : 'Scheduled'}
          </span>
          {hasStops && (
            <>
              <span class="glance-dot">•</span>
              <span class="glance-stops-count">
                {stops.length} {stops.length === 1 ? 'stop' : 'stops'}
              </span>
            </>
          )}
          {liveArrival && (
            <>
              <span class="glance-dot">•</span>
              <span class="live-eta-pill">
                ⚡ Live in {liveArrival.minutesAway} min
              </span>
            </>
          )}
        </div>

        {(() => {
          const stationOutages = [
            ...findOutagesForStop(leg.boardStopId, leg.boardStopName, outages),
            ...findOutagesForStop(leg.exitStopId, leg.exitStopName, outages),
          ];
          const unique = Array.from(
            new Map(stationOutages.map((o) => [o.equipmentId, o])).values()
          );
          if (unique.length === 0) return null;
          return (
            <div class="accessibility-outage-banner" role="note">
              {unique.slice(0, 2).map((o) => (
                <div key={o.equipmentId}>
                  ⚠ Elevator outage at {o.stationName}: {o.serving}
                  {o.estimatedReturn ? ` (est. ${o.estimatedReturn})` : ''}
                </div>
              ))}
            </div>
          );
        })()}

        {boardingCoach && (
          <div class="boarding-coach-headline" role="note" style={{ marginTop: '8px' }}>
            <div>
              <strong>🚇 {boardingCoach.carLabel}</strong> ({boardingCoach.carRange})
            </div>
            {boardingCoach.transferNote && (
              <div class="boarding-coach-meta-note">{boardingCoach.transferNote}</div>
            )}
            {boardingCoach.bestExitLabel && (
              <div class="boarding-coach-meta-note">
                Recommended exit: {boardingCoach.bestExitLabel}
                {boardingCoach.bestExitDistanceM
                  ? ` (~${boardingCoach.bestExitDistanceM} m to destination)`
                  : ''}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Stop Ladder or Graceful Empty State */}
      {!hasStops ? (
        <div class="leg-detail-empty" role="status">
          <div class="empty-icon-slot" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.75">
              <circle cx="12" cy="12" r="9" />
              <line x1="9" y1="9" x2="15" y2="15" />
              <line x1="15" y1="9" x2="9" y2="15" />
            </svg>
          </div>
          <span class="empty-title">Intermediate stop details unavailable</span>
          <span class="empty-subtitle">
            Scheduled timetable stops for this line could not be resolved from the offline pack. Board at {leg.boardStopName} and alight at {leg.exitStopName}.
          </span>
        </div>
      ) : (
        <div class="leg-stops-ladder" role="list" aria-label="Stop list for this leg">
          {stops.map((stop, idx) => {
            const isFirst = stop.isBoarding || idx === 0;
            const isLast = stop.isAlighting || idx === stops.length - 1;
            const isInterim = !isFirst && !isLast;

            return (
              <div
                key={idx}
                class={`ladder-stop-item leg-stop-item ${isFirst ? 'ladder-stop-board is-boarding' : ''} ${
                  isLast ? 'ladder-stop-alight is-alighting' : ''
                } ${isInterim ? 'ladder-stop-interim' : ''}`}
                role="listitem"
              >
                <div class="ladder-marker-col">
                  <div
                    class={`ladder-marker ${
                      isFirst
                        ? 'ladder-marker-board'
                        : isLast
                        ? 'ladder-marker-alight'
                        : 'ladder-marker-interim'
                    }`}
                    style={{ borderColor: routeColor }}
                  />
                  {!isLast && (
                    <div
                      class="ladder-connector-segment"
                      style={{ backgroundColor: routeColor }}
                    />
                  )}
                </div>

                <div class="ladder-stop-info">
                  <div class="ladder-stop-name-row">
                    <span
                      class={`ladder-stop-name leg-stop-name ${
                        isFirst || isLast ? 'ladder-stop-name-bold' : ''
                      }`}
                    >
                      {stop.stopName}
                    </span>
                    {isFirst && <span class="ladder-role-tag leg-stop-role-badge tag-board">Board</span>}
                    {isLast && <span class="ladder-role-tag leg-stop-role-badge tag-alight">Alight</span>}
                  </div>
                  <div class="ladder-stop-time-row">
                    <span class="ladder-stop-time leg-stop-time">
                      {formatClockTime(stop.time)}
                    </span>
                    <span class={`stop-time-source-badge ${isFirst && liveArrival ? 'badge-live' : 'badge-scheduled'}`}>
                      {isFirst && liveArrival ? 'Live' : 'Scheduled'}
                    </span>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
