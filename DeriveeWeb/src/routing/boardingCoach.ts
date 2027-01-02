import {
  MANHATTAN_GRID_BEARING,
  bearingDegrees,
  haversineMeters,
  localToLngLat,
} from './geoMath.ts';
import { normalizeStationKey } from './accessibility.ts';
import {
  getCityTransitConfig,
  type CityConsistZone,
  type CityTransitConfig,
} from './cityTransitConfig.ts';
import type {
  RouteItem,
  RoutePatternEntry,
  RoutingSegment,
  StopItem,
} from '../types/routing.ts';
import type {
  Coordinates,
  LegBoardingCoach,
  TrainCarZone,
} from '../types/streetRouting.ts';

interface TransferRule {
  stationTokens: string[];
  fromRoutes: string[];
  toRoutes: string[];
  carZone: TrainCarZone;
  transferKind: NonNullable<LegBoardingCoach['transferKind']>;
  note: string;
}

/**
 * Curated NYC Subway & Rail transfer car-positioning rules ported from Vneon boardingCoach.
 */
const NYC_TRANSFER_RULES: TransferRule[] = [
  {
    stationTokens: ['times sq', '42 st port', 'port authority'],
    fromRoutes: ['1', '2'],
    toRoutes: ['7', '7X'],
    carZone: 'rear',
    transferKind: 'escalator',
    note: 'Rear cars drop you at the 41st St escalators straight down to the deep 7 platform.',
  },
  {
    stationTokens: ['times sq', '42 st port'],
    fromRoutes: ['N', 'Q', 'R', 'W'],
    toRoutes: ['7', '7X'],
    carZone: 'rear',
    transferKind: 'escalator',
    note: 'South end of the Broadway platform leads straight to the 7 platform escalators.',
  },
  {
    stationTokens: ['times sq', 'port authority'],
    fromRoutes: ['7', '7X'],
    toRoutes: ['A', 'C', 'E'],
    carZone: 'front',
    transferKind: 'passageway',
    note: 'Front cars exit directly into the 41st St Transfer Passageway toward 8th Ave A/C/E.',
  },
  {
    stationTokens: ['times sq', 'port authority'],
    fromRoutes: ['A', 'C', 'E'],
    toRoutes: ['1', '2', '3', 'N', 'Q', 'R', 'W', '7', '7X'],
    carZone: 'middle',
    transferKind: 'passageway',
    note: 'Center cars line up with the 41st St underground passageway to 7th Ave & Broadway.',
  },
  {
    stationTokens: ['union sq', '14 st union'],
    fromRoutes: ['N', 'Q', 'R', 'W'],
    toRoutes: ['L'],
    carZone: 'rear',
    transferKind: 'stairs',
    note: 'South end of the N/Q/R/W platform drops directly onto the 14th St L crosstown stairs.',
  },
  {
    stationTokens: ['union sq', '14 st union'],
    fromRoutes: ['4', '5', '6'],
    toRoutes: ['L'],
    carZone: 'rear',
    transferKind: 'stairs',
    note: 'Rear cars exit right above the L train crosstown transfer mezzanine.',
  },
  {
    stationTokens: ['union sq', '14 st union'],
    fromRoutes: ['L'],
    toRoutes: ['4', '5', '6', 'N', 'Q', 'R', 'W'],
    carZone: 'middle',
    transferKind: 'escalator',
    note: 'Middle cars open straight onto the central Union Sq escalators up to 4/5/6 & N/Q/R/W.',
  },
  {
    stationTokens: ['grand central'],
    fromRoutes: ['4', '5', '6'],
    toRoutes: ['7', '7X'],
    carZone: 'rear',
    transferKind: 'escalator',
    note: 'South end (42nd St) has the fastest direct escalators down to the Flushing 7 island.',
  },
  {
    stationTokens: ['grand central'],
    fromRoutes: ['7', '7X'],
    toRoutes: ['4', '5', '6'],
    carZone: 'front',
    transferKind: 'escalator',
    note: 'Front cars unload at the Lexington Ave escalators up to the 4/5/6 platforms.',
  },
  {
    stationTokens: ['atlantic ave', 'barclays'],
    fromRoutes: ['2', '3', '4', '5'],
    toRoutes: ['B', 'D', 'N', 'Q', 'R'],
    carZone: 'middle',
    transferKind: 'stairs',
    note: 'Center cars align with the main Atlantic Terminal concourse for B/D/N/Q/R & LIRR.',
  },
  {
    stationTokens: ['fulton st', 'world trade', 'wtc'],
    fromRoutes: ['2', '3', '4', '5', 'A', 'C', 'J', 'Z'],
    toRoutes: ['E', 'R', 'W', 'A', 'C'],
    carZone: 'middle',
    transferKind: 'passageway',
    note: 'Center cars connect directly into the Dey St underground concourse toward WTC.',
  },
  {
    stationTokens: ['14 st 6 ave', '14 st 8 ave', '14 st'],
    fromRoutes: ['F', 'M', '1', '2', '3', 'A', 'C', 'E'],
    toRoutes: ['L'],
    carZone: 'middle',
    transferKind: 'stairs',
    note: 'Center cars sit closest to the 14th St L crosstown transfer corridor.',
  },
  {
    stationTokens: ['court sq'],
    fromRoutes: ['7', '7X', 'E', 'M'],
    toRoutes: ['G'],
    carZone: 'middle',
    transferKind: 'passageway',
    note: 'Use the moving-walkway glass transfer corridor between the 7/E and G platforms.',
  },
];

interface HubExitSpec {
  stationTokens: string[];
  exits: Array<{ label: string; coord: Coordinates }>;
}

function exitPortal(
  center: Coordinates,
  label: string,
  rx: number,
  ry: number,
  bearingDeg = MANHATTAN_GRID_BEARING
): { label: string; coord: Coordinates } {
  const [lng, lat] = localToLngLat(center, rx, ry, bearingDeg);
  return { label, coord: { lat, lng } };
}

const CURATED_HUB_EXITS: HubExitSpec[] = [
  {
    stationTokens: ['times sq'],
    exits: [
      exitPortal({ lat: 40.7559, lng: -73.9871 }, '42 St & 7 Ave', -34, 68),
      exitPortal({ lat: 40.7559, lng: -73.9871 }, '42 St & Broadway', 34, 62),
      exitPortal({ lat: 40.7559, lng: -73.9871 }, '40 St & 7 Ave', -30, -68),
      exitPortal({ lat: 40.7559, lng: -73.9871 }, '42 St & 8 Ave', -242, 78),
    ],
  },
  {
    stationTokens: ['grand central'],
    exits: [
      exitPortal({ lat: 40.7527, lng: -73.9772 }, '42 St & Lex Ave', 46, -56),
      exitPortal({ lat: 40.7527, lng: -73.9772 }, '42 St & Vanderbilt', -64, -46),
      exitPortal({ lat: 40.7527, lng: -73.9772 }, '45 St & Madison', -72, 82),
    ],
  },
  {
    stationTokens: ['34 st penn', 'penn station'],
    exits: [
      exitPortal({ lat: 40.7506, lng: -73.9935 }, '34 St & 7 Ave', 70, 58),
      exitPortal({ lat: 40.7506, lng: -73.9935 }, '34 St & 8 Ave / Moynihan', -74, 54),
    ],
  },
  {
    stationTokens: ['union sq'],
    exits: [
      exitPortal({ lat: 40.7347, lng: -73.9899 }, '14 St & Broadway', -36, -54),
      exitPortal({ lat: 40.7347, lng: -73.9899 }, '14 St & Park Ave S', 38, -54),
    ],
  },
  {
    stationTokens: ['fulton st', 'world trade'],
    exits: [
      exitPortal({ lat: 40.7114, lng: -74.0082 }, 'Broadway & Fulton St', 68, 44),
      exitPortal({ lat: 40.7114, lng: -74.0082 }, 'WTC Oculus', -146, 54),
    ],
  },
  {
    stationTokens: ['atlantic ave', 'barclays'],
    exits: [
      exitPortal({ lat: 40.6844, lng: -73.9776 }, 'Flatbush & Atlantic Ave', -44, 52),
      exitPortal({ lat: 40.6844, lng: -73.9776 }, 'Atlantic Terminal', 58, -32),
    ],
  },
  {
    stationTokens: ['bedford ave'],
    exits: [
      exitPortal({ lat: 40.7173, lng: -73.9568 }, 'Bedford Ave & N 7 St', -10, -64),
      exitPortal({ lat: 40.7173, lng: -73.9568 }, 'Driggs Ave & N 7 St', 10, 64),
    ],
  },
];

export function getConsistZonesForRoute(
  routeId?: string,
  cityConfig?: CityTransitConfig
): CityConsistZone[] {
  const cfg = cityConfig ?? getCityTransitConfig();
  const id = (routeId ?? '').toUpperCase();
  if (id && cfg.consistZonesByRoute[id]) {
    return cfg.consistZonesByRoute[id];
  }
  if (id) {
    for (const entry of cfg.consistZonesByPrefix) {
      if (id.startsWith(entry.prefix)) {
        return entry.zones;
      }
    }
  }
  return cfg.defaultConsistZones;
}

export function isPlaceholderExitLabel(label: string): boolean {
  return /^(main|secondary|alt|alternate)\s+entrance$/i.test(label.trim());
}

/**
 * Determine whether a transit leg is non-rail (bus/ferry/jitney) and should skip
 * car-zone boarding coaching. Only explicit bus stop type `'b'` / `'f'` or bus-style
 * route codes are excluded; untyped stops default to rail-eligible for compatibility.
 */
function isNonRailLeg(
  boardStop: StopItem | undefined,
  exitStop: StopItem | undefined,
  routeLabel: string | undefined
): boolean {
  if (boardStop?.t === 'b' || exitStop?.t === 'b') return true;
  if (boardStop?.t === 'f' || exitStop?.t === 'f') return true;
  if (boardStop?.t === 's' || boardStop?.t === 'r') return false;
  if (routeLabel) {
    const upper = routeLabel.toUpperCase().trim();
    if (/^(M|B|Q|BX|X|QM|BM|SIM)\d+[A-Z]*$/.test(upper) || upper === 'JIT' || upper.startsWith('FER')) {
      return true;
    }
  }
  return false;
}

function zoneCopy(
  zone: TrainCarZone,
  routeId?: string,
  cityConfig?: CityTransitConfig
): { carLabel: string; carRange: string } {
  const zones = getConsistZonesForRoute(routeId, cityConfig);
  const match = zones.find((z) => z.id === zone) ?? zones[0];
  const carLabel = `${match.label} cars`;
  if (/^\d/.test(match.cars)) {
    return {
      carLabel,
      carRange: match.cars.includes('–') ? `Cars ${match.cars}` : `Car ${match.cars}`,
    };
  }
  return {
    carLabel,
    carRange: `${match.label} section`,
  };
}

/**
 * Determine which end of the train (front / middle / rear) sits closest to `targetCoord`
 * given the train's travel bearing approaching `alightCoord`.
 */
export function inferCarZoneByGeometry(
  fromCoord: Coordinates,
  alightCoord: Coordinates,
  targetCoord: Coordinates
): TrainCarZone {
  const dist = haversineMeters(alightCoord, targetCoord);
  if (dist < 22) return 'middle';
  const trainBearing = bearingDegrees(fromCoord, alightCoord);
  const exitBearing = bearingDegrees(alightCoord, targetCoord);
  const diffRad = ((exitBearing - trainBearing) * Math.PI) / 180;
  const projection = Math.cos(diffRad);
  if (projection > 0.35) return 'front';
  if (projection < -0.35) return 'rear';
  return 'middle';
}

export function findBestStreetExitForStop(
  stopName: string | undefined,
  destinationCoord: Coordinates
): { label: string; distanceM: number; lat: number; lng: number } | null {
  if (!stopName) return null;
  const norm = normalizeStationKey(stopName);
  if (!norm) return null;
  const hub = CURATED_HUB_EXITS.find((h) =>
    h.stationTokens.some((tok) => norm.includes(tok))
  );
  if (!hub || hub.exits.length === 0) return null;
  const validExits = hub.exits.filter((e) => !isPlaceholderExitLabel(e.label));
  if (validExits.length === 0) return null;

  let best = validExits[0];
  let bestDist = haversineMeters(best.coord, destinationCoord);
  for (let i = 1; i < validExits.length; i++) {
    const d = haversineMeters(validExits[i].coord, destinationCoord);
    if (d < bestDist) {
      bestDist = d;
      best = validExits[i];
    }
  }
  return {
    label: best.label,
    distanceM: Math.round(bestDist),
    lat: best.coord.lat,
    lng: best.coord.lng,
  };
}

function resolveHumanRouteLabel(
  routeId: number,
  patternsMap?: RoutePatternEntry[] | null,
  routesMap?: Map<string, RouteItem> | null
): string | undefined {
  const patternRouteId =
    patternsMap && Array.isArray(patternsMap)
      ? patternsMap[routeId]?.route_id?.trim()
      : undefined;
  if (patternRouteId) {
    const shortName = routesMap?.get(patternRouteId)?.shortName?.trim();
    return shortName || patternRouteId;
  }
  return undefined;
}

export interface ItineraryCoachingResult {
  byLegIndex: Record<number, LegBoardingCoach>;
  headline: string | null;
}

/**
 * Compute per-transit-leg boarding car positioning & optimal exit guidance for an itinerary.
 */
export function computeItineraryCoaching(params: {
  segments: RoutingSegment[];
  stopsMap: Map<number, StopItem>;
  patternsMap?: RoutePatternEntry[] | null;
  routesMap?: Map<string, RouteItem> | null;
  destinationCoord?: Coordinates;
  cityId?: string;
  cityConfig?: CityTransitConfig;
}): ItineraryCoachingResult {
  const { segments, stopsMap, patternsMap, routesMap, destinationCoord, cityId, cityConfig } =
    params;
  const resolvedCityConfig = cityConfig ?? getCityTransitConfig(cityId);
  const byLegIndex: Record<number, LegBoardingCoach> = {};
  if (!segments || segments.length === 0) {
    return { byLegIndex, headline: null };
  }

  const transitSegs = segments
    .filter((s) => !s.is_transfer)
    .map((seg, legIndex) => ({ seg, legIndex }));

  if (transitSegs.length === 0) {
    return { byLegIndex, headline: null };
  }

  let firstCoach: LegBoardingCoach | null = null;
  let finalExitLabel: string | null = null;

  for (let i = 0; i < transitSegs.length; i++) {
    const { seg, legIndex } = transitSegs[i];
    const nextEntry = i + 1 < transitSegs.length ? transitSegs[i + 1] : null;
    const boardStop = stopsMap.get(seg.board_stop_id);
    const exitStop = stopsMap.get(seg.exit_stop_id);
    const boardCoord = boardStop
      ? { lat: boardStop.lat, lng: boardStop.lon }
      : null;
    const exitCoord = exitStop
      ? { lat: exitStop.lat, lng: exitStop.lon }
      : null;

    const fromRouteLabel = resolveHumanRouteLabel(seg.route_id, patternsMap, routesMap);
    // Restrict car-zone and exit coaching to subway/rail legs (skip buses/jitneys/ferries)
    if (isNonRailLeg(boardStop, exitStop, fromRouteLabel)) {
      continue;
    }

    const nextRouteLabel = nextEntry
      ? resolveHumanRouteLabel(nextEntry.seg.route_id, patternsMap, routesMap)
      : undefined;

    let carZone: TrainCarZone = 'middle';
    let transferNote: string | undefined;
    let transferKind: LegBoardingCoach['transferKind'];
    let bestExitLabel: string | undefined;
    let bestExitDistanceM: number | undefined;

    if (nextEntry) {
      const exitNorm = exitStop ? normalizeStationKey(exitStop.name) : '';
      const nextBoardStop = stopsMap.get(nextEntry.seg.board_stop_id);
      const nextBoardNorm = nextBoardStop ? normalizeStationKey(nextBoardStop.name) : '';

      const rule =
        fromRouteLabel && nextRouteLabel && resolvedCityConfig.cityId === 'nyc'
          ? NYC_TRANSFER_RULES.find(
              (r) =>
                r.stationTokens.some(
                  (tok) =>
                    (exitNorm && exitNorm.includes(tok)) ||
                    (nextBoardNorm && nextBoardNorm.includes(tok))
                ) &&
                r.fromRoutes.includes(fromRouteLabel.toUpperCase()) &&
                r.toRoutes.includes(nextRouteLabel.toUpperCase())
            )
          : undefined;

      if (rule) {
        carZone = rule.carZone;
        transferKind = rule.transferKind;
        transferNote = rule.note;
      } else if (boardCoord && exitCoord && nextBoardStop) {
        carZone = inferCarZoneByGeometry(boardCoord, exitCoord, {
          lat: nextBoardStop.lat,
          lng: nextBoardStop.lon,
        });
        transferKind = 'stairs';
        const targetText = nextRouteLabel ? `${nextRouteLabel} train` : 'next line';
        const stationText = exitStop?.name || 'transfer station';
        transferNote = `Board ${zoneCopy(carZone, fromRouteLabel, resolvedCityConfig).carLabel.toLowerCase()} for shortest connection to ${targetText} at ${stationText}.`;
      }
    } else if (exitStop) {
      const targetDest = destinationCoord ?? exitCoord;
      if (targetDest) {
        const bestExit = findBestStreetExitForStop(exitStop.name, targetDest);
        if (bestExit && !isPlaceholderExitLabel(bestExit.label)) {
          bestExitLabel = bestExit.label;
          bestExitDistanceM = bestExit.distanceM;
          finalExitLabel = bestExit.label;
          if (boardCoord && exitCoord) {
            carZone = inferCarZoneByGeometry(boardCoord, exitCoord, {
              lat: bestExit.lat,
              lng: bestExit.lng,
            });
          }
        } else if (boardCoord && exitCoord && destinationCoord) {
          carZone = inferCarZoneByGeometry(boardCoord, exitCoord, destinationCoord);
        }
      }
    }

    const { carLabel, carRange } = zoneCopy(carZone, fromRouteLabel, resolvedCityConfig);
    const coach: LegBoardingCoach = {
      legIndex,
      carZone,
      carLabel,
      carRange,
      transferNote,
      transferKind,
      bestExitLabel,
      bestExitDistanceM,
    };

    byLegIndex[legIndex] = coach;
    if (!firstCoach) firstCoach = coach;
  }

  let headline: string | null = null;
  if (firstCoach && finalExitLabel) {
    headline = `Board ${firstCoach.carLabel.toLowerCase()} (${firstCoach.carRange}) · Best exit: ${finalExitLabel}`;
  } else if (firstCoach) {
    headline = `Board ${firstCoach.carLabel.toLowerCase()} (${firstCoach.carRange})`;
  } else if (finalExitLabel) {
    headline = `Best exit: ${finalExitLabel}`;
  }

  return { byLegIndex, headline };
}
