import {
  EARTH_M_PER_DEG_LAT,
  MANHATTAN_GRID_BEARING,
  bearingDegrees,
  formatClockTimestamp,
  getNycMinutesSinceMidnight,
  haversineMeters,
} from './geoMath.ts';
import { getCityTransitConfig } from './cityTransitConfig.ts';
import type {
  BikeDock,
  Coordinates,
  DockGateResult,
  MultimodalItinerary,
  StreetLegHydrationResult,
  StreetLegSpec,
  StreetManeuver,
  StreetRouteMode,
  TransitResnapRequest,
  TransitResnapResponse,
} from '../types/streetRouting.ts';

export type WaterBarrierId =
  | 'hudson_river'
  | 'east_river'
  | 'newtown_creek'
  | 'harlem_river'
  | 'gowanus_canal';

export interface BridgePortal {
  id: string;
  name: string;
  barrier: WaterBarrierId;
  /** Walkable entrance on side A (West or South bank) */
  walkA: Coordinates;
  /** Walkable entrance on side B (East or North bank) */
  walkB: Coordinates;
  /** Bike entrance on side A (West or South bank) */
  bikeA: Coordinates;
  /** Bike entrance on side B (East or North bank) */
  bikeB: Coordinates;
  /** Mid-span anchor so bridge geometry stays on deck */
  midSpan: Coordinates;
  /** Published span length between approaches (meters) */
  spanMeters: number;
  /** Whether bicycles are permitted */
  allowsBike: boolean;
  /** True if pedestrian span requires staircase ramps (avoided when avoidStairs is enabled) */
  hasStairs?: boolean;
  /** Optional operational hours (e.g. High Bridge 7 AM-10 PM) */
  openHour?: number;
  closeHour?: number;
  walkAdvisory?: string;
  bikeAdvisory?: string;
}

type Polyline2D = Array<[number, number]>; // [lng, lat]

/** Simplified water-barrier centerlines covering all major NYC/NJ waterway obstacles. */
export const WATER_BARRIERS: Record<WaterBarrierId, Polyline2D> = {
  hudson_river: [
    [-74.022, 40.660],
    [-74.022, 40.675],
    [-74.021, 40.705],
    [-74.018, 40.734],
    [-74.011, 40.756],
    [-74.003, 40.772],
    [-73.988, 40.796],
    [-73.968, 40.825],
    [-73.954, 40.852],
    [-73.938, 40.882],
  ],
  east_river: [
    [-74.022, 40.660],
    [-74.016, 40.674],
    [-74.009, 40.688],
    [-74.001, 40.703],
    [-73.995, 40.706],
    [-73.988, 40.708],
    [-73.972, 40.714],
    [-73.969, 40.728],
    [-73.967, 40.736],
    [-73.964, 40.745],
    [-73.954, 40.757],
    [-73.943, 40.770],
    [-73.935, 40.781],
    [-73.927, 40.794],
  ],
  newtown_creek: [
    [-73.964, 40.7372],
    [-73.954, 40.7392],
    [-73.947, 40.7366],
    [-73.938, 40.7295],
    [-73.928, 40.7225],
    [-73.920, 40.7165],
  ],
  harlem_river: [
    [-73.928, 40.797],
    [-73.932, 40.812],
    [-73.934, 40.828],
    [-73.930, 40.843],
    [-73.920, 40.855],
    [-73.913, 40.865],
    [-73.911, 40.875],
  ],
  gowanus_canal: [
    [-73.9868, 40.6815],
    [-73.9896, 40.6775],
    [-73.9922, 40.6738],
    [-73.9965, 40.6700],
    [-74.0015, 40.6665],
  ],
};

/**
 * Curated 22-span NYC pedestrian & bicycle bridge portal registry.
 * Separate walk/bike approaches reflect real NYC bridge access (Williamsburg South Walk
 * vs North Bike, Manhattan Bridge South Walk vs North Bike, Queensboro South Walk vs North Bike,
 * GWB South Walk vs North Shared-Use Path, RFK stairs advisory, High Bridge 10 PM curfew).
 */
export const NYC_BRIDGE_PORTALS: BridgePortal[] = [
  // -- East River Crossings --
  {
    id: 'brooklyn-bridge',
    name: 'Brooklyn Bridge',
    barrier: 'east_river',
    walkA: { lat: 40.7122, lng: -74.0046 },
    walkB: { lat: 40.7001, lng: -73.9895 },
    bikeA: { lat: 40.7126, lng: -74.0038 },
    bikeB: { lat: 40.6989, lng: -73.9899 },
    midSpan: { lat: 40.7061, lng: -73.9969 },
    spanMeters: 1825,
    allowsBike: true,
    bikeAdvisory: 'Use dedicated 2-way inner roadway bike lane on Brooklyn Bridge.',
  },
  {
    id: 'manhattan-bridge',
    name: 'Manhattan Bridge',
    barrier: 'east_river',
    walkA: { lat: 40.7158, lng: -73.9953 },
    walkB: { lat: 40.7006, lng: -73.9873 },
    bikeA: { lat: 40.7164, lng: -73.9962 },
    bikeB: { lat: 40.7001, lng: -73.9866 },
    midSpan: { lat: 40.7075, lng: -73.9908 },
    spanMeters: 2089,
    allowsBike: true,
    walkAdvisory: 'South walkway entrance at Canal & Forsyth St.',
    bikeAdvisory: 'North bike path entrance at Canal & Chrystie St.',
  },
  {
    id: 'williamsburg-bridge',
    name: 'Williamsburg Bridge',
    barrier: 'east_river',
    walkA: { lat: 40.7183, lng: -73.9854 },
    walkB: { lat: 40.7107, lng: -73.9626 },
    bikeA: { lat: 40.7187, lng: -73.9866 },
    bikeB: { lat: 40.7102, lng: -73.9598 },
    midSpan: { lat: 40.7136, lng: -73.9725 },
    spanMeters: 2227,
    allowsBike: true,
    walkAdvisory: 'Use Williamsburg Bridge South Pedestrian Path (Delancey & Clinton).',
    bikeAdvisory: 'Use Williamsburg Bridge North Bike Path (Delancey & Suffolk <-> Roebling St).',
  },
  {
    id: 'queensboro-bridge',
    name: 'Ed Koch Queensboro Bridge',
    barrier: 'east_river',
    walkA: { lat: 40.7595, lng: -73.9624 },
    walkB: { lat: 40.7510, lng: -73.9442 },
    bikeA: { lat: 40.7611, lng: -73.9621 },
    bikeB: { lat: 40.7518, lng: -73.9436 },
    midSpan: { lat: 40.7568, lng: -73.9546 },
    spanMeters: 1950,
    allowsBike: true,
    walkAdvisory: 'South Outer Roadway pedestrian path (E 59 St <-> Queens Plaza S).',
    bikeAdvisory: 'North Outer Roadway dedicated bikeway (E 60 St <-> Crescent St).',
  },
  {
    id: 'wards-island-103',
    name: 'Wards Island 103rd St Footbridge',
    barrier: 'east_river',
    walkA: { lat: 40.7873, lng: -73.9384 },
    walkB: { lat: 40.7859, lng: -73.9301 },
    bikeA: { lat: 40.7873, lng: -73.9384 },
    bikeB: { lat: 40.7859, lng: -73.9301 },
    midSpan: { lat: 40.7866, lng: -73.9342 },
    spanMeters: 620,
    allowsBike: true,
    bikeAdvisory: 'Dismount on footbridge ramps; connects to Randalls Island & Queens via RFK.',
  },
  {
    id: 'rfk-bridge',
    name: 'RFK (Triborough) Bridge',
    barrier: 'east_river',
    walkA: { lat: 40.8012, lng: -73.9334 },
    walkB: { lat: 40.7752, lng: -73.9182 },
    bikeA: { lat: 40.8012, lng: -73.9334 },
    bikeB: { lat: 40.7752, lng: -73.9182 },
    midSpan: { lat: 40.7832, lng: -73.9248 },
    spanMeters: 2700,
    allowsBike: true,
    hasStairs: true,
    walkAdvisory: 'RFK Queens span uses pedestrian staircase ramps.',
    bikeAdvisory: 'Stairs on RFK Queens span -- bike dismount / walk-channel required.',
  },

  // -- Newtown Creek Crossings (Greenpoint BK <-> LIC Queens) --
  {
    id: 'pulaski-bridge',
    name: 'Pulaski Bridge',
    barrier: 'newtown_creek',
    walkA: { lat: 40.7366, lng: -73.9519 },
    walkB: { lat: 40.7438, lng: -73.9508 },
    bikeA: { lat: 40.7364, lng: -73.9522 },
    bikeB: { lat: 40.7440, lng: -73.9511 },
    midSpan: { lat: 40.7404, lng: -73.9515 },
    spanMeters: 860,
    allowsBike: true,
    bikeAdvisory: 'Protected 2-way bike lane on west side of Pulaski Bridge.',
  },
  {
    id: 'greenpoint-ave-bridge',
    name: 'Greenpoint Ave (J.J. Byrne) Bridge',
    barrier: 'newtown_creek',
    walkA: { lat: 40.7327, lng: -73.9438 },
    walkB: { lat: 40.7346, lng: -73.9403 },
    bikeA: { lat: 40.7327, lng: -73.9438 },
    bikeB: { lat: 40.7346, lng: -73.9403 },
    midSpan: { lat: 40.7336, lng: -73.9421 },
    spanMeters: 360,
    allowsBike: true,
  },
  {
    id: 'kosciuszko-bridge',
    name: 'Kosciuszko Bridge',
    barrier: 'newtown_creek',
    walkA: { lat: 40.7244, lng: -73.9348 },
    walkB: { lat: 40.7285, lng: -73.9254 },
    bikeA: { lat: 40.7244, lng: -73.9348 },
    bikeB: { lat: 40.7285, lng: -73.9254 },
    midSpan: { lat: 40.7265, lng: -73.9301 },
    spanMeters: 1120,
    allowsBike: true,
  },

  // -- Hudson River Crossing (only GWB allows walk/bike; Holland/Lincoln are car-only) --
  {
    id: 'gwb-bridge',
    name: 'George Washington Bridge',
    barrier: 'hudson_river',
    walkA: { lat: 40.8511, lng: -73.9632 },
    walkB: { lat: 40.8492, lng: -73.9422 },
    bikeA: { lat: 40.8523, lng: -73.9630 },
    bikeB: { lat: 40.8506, lng: -73.9419 },
    midSpan: { lat: 40.8517, lng: -73.9527 },
    spanMeters: 1850,
    allowsBike: true,
    walkAdvisory: 'George Washington Bridge South Sidewalk (pedestrians).',
    bikeAdvisory: 'George Washington Bridge North Shared-Use Path (cyclists).',
  },

  // -- Harlem River Crossings (Manhattan <-> Bronx) --
  {
    id: 'willis-ave-bridge',
    name: 'Willis Ave Bridge',
    barrier: 'harlem_river',
    walkA: { lat: 40.8018, lng: -73.9316 },
    walkB: { lat: 40.8062, lng: -73.9259 },
    bikeA: { lat: 40.8018, lng: -73.9316 },
    bikeB: { lat: 40.8062, lng: -73.9259 },
    midSpan: { lat: 40.8039, lng: -73.9287 },
    spanMeters: 740,
    allowsBike: true,
  },
  {
    id: 'madison-ave-bridge',
    name: 'Madison Ave Bridge',
    barrier: 'harlem_river',
    walkA: { lat: 40.8136, lng: -73.9348 },
    walkB: { lat: 40.8124, lng: -73.9301 },
    bikeA: { lat: 40.8136, lng: -73.9348 },
    bikeB: { lat: 40.8124, lng: -73.9301 },
    midSpan: { lat: 40.8130, lng: -73.9325 },
    spanMeters: 440,
    allowsBike: true,
  },
  {
    id: 'macombs-dam-bridge',
    name: 'Macombs Dam Bridge',
    barrier: 'harlem_river',
    walkA: { lat: 40.8286, lng: -73.9364 },
    walkB: { lat: 40.8277, lng: -73.9296 },
    bikeA: { lat: 40.8286, lng: -73.9364 },
    bikeB: { lat: 40.8277, lng: -73.9296 },
    midSpan: { lat: 40.8281, lng: -73.9330 },
    spanMeters: 560,
    allowsBike: true,
  },
  {
    id: 'high-bridge',
    name: 'High Bridge',
    barrier: 'harlem_river',
    walkA: { lat: 40.8424, lng: -73.9316 },
    walkB: { lat: 40.8419, lng: -73.9268 },
    bikeA: { lat: 40.8424, lng: -73.9316 },
    bikeB: { lat: 40.8419, lng: -73.9268 },
    midSpan: { lat: 40.8421, lng: -73.9292 },
    spanMeters: 440,
    allowsBike: true,
    openHour: 7,
    closeHour: 22,
    walkAdvisory: 'High Bridge walkway open daily 7:00 AM–10:00 PM.',
    bikeAdvisory: 'High Bridge shared path open daily 7:00 AM–10:00 PM.',
  },
  {
    id: 'washington-bridge',
    name: 'Washington Bridge (181st St)',
    barrier: 'harlem_river',
    walkA: { lat: 40.8473, lng: -73.9312 },
    walkB: { lat: 40.8465, lng: -73.9242 },
    bikeA: { lat: 40.8473, lng: -73.9312 },
    bikeB: { lat: 40.8465, lng: -73.9242 },
    midSpan: { lat: 40.8469, lng: -73.9277 },
    spanMeters: 650,
    allowsBike: true,
  },
  {
    id: 'university-heights-bridge',
    name: 'University Heights Bridge (207th St)',
    barrier: 'harlem_river',
    walkA: { lat: 40.8634, lng: -73.9162 },
    walkB: { lat: 40.8622, lng: -73.9114 },
    bikeA: { lat: 40.8634, lng: -73.9162 },
    bikeB: { lat: 40.8622, lng: -73.9114 },
    midSpan: { lat: 40.8628, lng: -73.9138 },
    spanMeters: 430,
    allowsBike: true,
  },
  {
    id: 'broadway-bridge',
    name: 'Broadway Bridge (225th St)',
    barrier: 'harlem_river',
    walkA: { lat: 40.8726, lng: -73.9122 },
    walkB: { lat: 40.8748, lng: -73.9102 },
    bikeA: { lat: 40.8726, lng: -73.9122 },
    bikeB: { lat: 40.8748, lng: -73.9102 },
    midSpan: { lat: 40.8737, lng: -73.9112 },
    spanMeters: 310,
    allowsBike: true,
  },

  // -- Gowanus Canal Crossings (Carroll Gardens <-> Park Slope / Gowanus) --
  {
    id: 'union-st-gowanus',
    name: 'Union St Bridge',
    barrier: 'gowanus_canal',
    walkA: { lat: 40.6793, lng: -73.9901 },
    walkB: { lat: 40.6787, lng: -73.9873 },
    bikeA: { lat: 40.6793, lng: -73.9901 },
    bikeB: { lat: 40.6787, lng: -73.9873 },
    midSpan: { lat: 40.6790, lng: -73.9887 },
    spanMeters: 240,
    allowsBike: true,
  },
  {
    id: 'carroll-st-gowanus',
    name: 'Carroll St Bridge',
    barrier: 'gowanus_canal',
    walkA: { lat: 40.6778, lng: -73.9912 },
    walkB: { lat: 40.6771, lng: -73.9886 },
    bikeA: { lat: 40.6778, lng: -73.9912 },
    bikeB: { lat: 40.6771, lng: -73.9886 },
    midSpan: { lat: 40.6775, lng: -73.9899 },
    spanMeters: 220,
    allowsBike: true,
  },
  {
    id: 'third-st-gowanus',
    name: '3rd St Bridge',
    barrier: 'gowanus_canal',
    walkA: { lat: 40.6750, lng: -73.9928 },
    walkB: { lat: 40.6743, lng: -73.9902 },
    bikeA: { lat: 40.6750, lng: -73.9928 },
    bikeB: { lat: 40.6743, lng: -73.9902 },
    midSpan: { lat: 40.6747, lng: -73.9915 },
    spanMeters: 230,
    allowsBike: true,
  },
  {
    id: 'ninth-st-gowanus',
    name: '9th St Bridge',
    barrier: 'gowanus_canal',
    walkA: { lat: 40.6731, lng: -73.9951 },
    walkB: { lat: 40.6721, lng: -73.9919 },
    bikeA: { lat: 40.6731, lng: -73.9951 },
    bikeB: { lat: 40.6721, lng: -73.9919 },
    midSpan: { lat: 40.6726, lng: -73.9935 },
    spanMeters: 280,
    allowsBike: true,
  },
];

/** Central Park sunken transverse roads & bike-legal crossings. */
const CENTRAL_PARK_TRANSVERSE_CROSSINGS = [
  {
    name: '65th St Transverse',
    west: { lat: 40.7720, lng: -73.9789 },
    east: { lat: 40.7676, lng: -73.9693 },
    bikeLegal: false,
  },
  {
    name: '72nd St Terrace Drive',
    west: { lat: 40.7759, lng: -73.9760 },
    east: { lat: 40.7720, lng: -73.9665 },
    mid: { lat: 40.7740, lng: -73.9712 },
    bikeLegal: true,
  },
  {
    name: '79th St Transverse',
    west: { lat: 40.7805, lng: -73.9731 },
    east: { lat: 40.7764, lng: -73.9631 },
    bikeLegal: false,
  },
  {
    name: '86th St Transverse',
    west: { lat: 40.7852, lng: -73.9694 },
    east: { lat: 40.7811, lng: -73.9597 },
    bikeLegal: false,
  },
  {
    name: '97th St Transverse',
    west: { lat: 40.7924, lng: -73.9642 },
    east: { lat: 40.7883, lng: -73.9545 },
    bikeLegal: false,
  },
  {
    name: '102nd St Cross Drive',
    west: { lat: 40.7955, lng: -73.9619 },
    east: { lat: 40.7916, lng: -73.9522 },
    mid: { lat: 40.7936, lng: -73.9571 },
    bikeLegal: true,
  },
];

const CENTRAL_PARK_AXIS_LINE: Polyline2D = [
  [-73.9776, 40.7662],
  [-73.9712, 40.7740],
  [-73.9660, 40.7818],
  [-73.9610, 40.7892],
  [-73.9540, 40.7995],
];

function orient2d(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number
): number {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}

function segmentsIntersect(
  a: [number, number],
  b: [number, number],
  c: [number, number],
  d: [number, number]
): boolean {
  const o1 = orient2d(a[0], a[1], b[0], b[1], c[0], c[1]);
  const o2 = orient2d(a[0], a[1], b[0], b[1], d[0], d[1]);
  const o3 = orient2d(c[0], c[1], d[0], d[1], a[0], a[1]);
  const o4 = orient2d(c[0], c[1], d[0], d[1], b[0], b[1]);
  return o1 * o2 < 0 && o3 * o4 < 0;
}

function segmentIntersectsPolyline(
  a: Coordinates,
  b: Coordinates,
  poly: Polyline2D
): boolean {
  const pA: [number, number] = [a.lng, a.lat];
  const pB: [number, number] = [b.lng, b.lat];
  for (let i = 0; i < poly.length - 1; i++) {
    if (segmentsIntersect(pA, pB, poly[i], poly[i + 1])) {
      return true;
    }
  }
  return false;
}

export function getCityWaterBarriers(
  cityId?: string
): Partial<Record<WaterBarrierId, Polyline2D>> {
  return getCityTransitConfig(cityId).cityId === 'nyc' ? WATER_BARRIERS : {};
}

export function getCityBridgePortals(cityId?: string): BridgePortal[] {
  return getCityTransitConfig(cityId).cityId === 'nyc' ? NYC_BRIDGE_PORTALS : [];
}

/**
 * Checks whether a straight line between `a` and `b` crosses a configured water barrier.
 * Non-NYC cities fall back cleanly to zero NYC water barriers.
 */
export function segmentsCrossBarrier(
  a: Coordinates,
  b: Coordinates,
  cityId?: string
): { blocked: boolean; barrier?: WaterBarrierId } {
  const barriers = getCityWaterBarriers(cityId);
  const order: WaterBarrierId[] = [
    'hudson_river',
    'east_river',
    'newtown_creek',
    'harlem_river',
    'gowanus_canal',
  ];
  for (const id of order) {
    const poly = barriers[id];
    if (poly && segmentIntersectsPolyline(a, b, poly)) {
      return { blocked: true, barrier: id };
    }
  }
  return { blocked: false };
}

function interpolateRiverLng(poly: Polyline2D, lat: number): number {
  if (lat <= poly[0][1]) return poly[0][0];
  if (lat >= poly[poly.length - 1][1]) return poly[poly.length - 1][0];
  for (let i = 0; i < poly.length - 1; i++) {
    const [lng1, lat1] = poly[i];
    const [lng2, lat2] = poly[i + 1];
    if (lat >= lat1 && lat <= lat2) {
      const t = (lat - lat1) / Math.max(1e-9, lat2 - lat1);
      return lng1 + (lng2 - lng1) * t;
    }
  }
  return poly[0][0];
}

/**
 * True if coordinate lies inside Manhattan's Commissioners' Plan 29-degree street grid
 * (~14th St to 155th St between Hudson River and East/Harlem Rivers).
 */
export function isInManhattanGrid(c: Coordinates): boolean {
  if (c.lat < 40.7305 || c.lat > 40.836) return false;
  const hudsonLng = interpolateRiverLng(WATER_BARRIERS.hudson_river, c.lat);
  const eastPoly =
    c.lat <= 40.794 ? WATER_BARRIERS.east_river : WATER_BARRIERS.harlem_river;
  const eastLng = interpolateRiverLng(eastPoly, c.lat);
  return c.lng > hudsonLng + 0.002 && c.lng < eastLng - 0.0015;
}

/**
 * Computes Manhattan 29-degree-rotated L1 street distance between two coordinates.
 */
export function manhattanRotatedL1Meters(a: Coordinates, b: Coordinates): number {
  const meanLat = ((a.lat + b.lat) / 2) * (Math.PI / 180);
  const eastM = (b.lng - a.lng) * EARTH_M_PER_DEG_LAT * Math.cos(meanLat);
  const northM = (b.lat - a.lat) * EARTH_M_PER_DEG_LAT;
  const rad = (MANHATTAN_GRID_BEARING * Math.PI) / 180;
  const sin = Math.sin(rad);
  const cos = Math.cos(rad);
  const u = eastM * sin + northM * cos;
  const v = eastM * cos - northM * sin;
  return Math.abs(u) + Math.abs(v);
}

function manhattanGridElbow(a: Coordinates, b: Coordinates): Coordinates {
  const meanLat = ((a.lat + b.lat) / 2) * (Math.PI / 180);
  const cosLat = Math.cos(meanLat);
  const eastM = (b.lng - a.lng) * EARTH_M_PER_DEG_LAT * cosLat;
  const northM = (b.lat - a.lat) * EARTH_M_PER_DEG_LAT;
  const rad = (MANHATTAN_GRID_BEARING * Math.PI) / 180;
  const sin = Math.sin(rad);
  const cos = Math.cos(rad);
  const u = eastM * sin + northM * cos;
  const elbowEast = u * sin;
  const elbowNorth = u * cos;
  return {
    lat: Number((a.lat + elbowNorth / EARTH_M_PER_DEG_LAT).toFixed(6)),
    lng: Number((a.lng + elbowEast / (EARTH_M_PER_DEG_LAT * cosLat)).toFixed(6)),
  };
}

/** Estimate street-network distance between two unblocked points. */
export function estimateStreetDistanceMeters(a: Coordinates, b: Coordinates): number {
  const crow = haversineMeters(a, b);
  if (crow < 25) return Math.round(crow);
  if (isInManhattanGrid(a) && isInManhattanGrid(b)) {
    return Math.round(Math.max(crow, manhattanRotatedL1Meters(a, b)));
  }
  return Math.round(crow * 1.26);
}

function cardinalDirection(bearing: number): string {
  const dirs = ['North', 'Northeast', 'East', 'Southeast', 'South', 'Southwest', 'West', 'Northwest'];
  return dirs[Math.round((((bearing % 360) + 360) % 360) / 45) % 8];
}

function buildLocalPolyline(a: Coordinates, b: Coordinates): Array<[number, number]> {
  const crow = haversineMeters(a, b);
  if (crow < 80) {
    return [
      [Number(a.lng.toFixed(6)), Number(a.lat.toFixed(6))],
      [Number(b.lng.toFixed(6)), Number(b.lat.toFixed(6))],
    ];
  }
  if (isInManhattanGrid(a) && isInManhattanGrid(b)) {
    const elbow = manhattanGridElbow(a, b);
    const leg1 = haversineMeters(a, elbow);
    const leg2 = haversineMeters(elbow, b);
    if (leg1 > 45 && leg2 > 45) {
      return [
        [Number(a.lng.toFixed(6)), Number(a.lat.toFixed(6))],
        [elbow.lng, elbow.lat],
        [Number(b.lng.toFixed(6)), Number(b.lat.toFixed(6))],
      ];
    }
  }
  return [
    [Number(a.lng.toFixed(6)), Number(a.lat.toFixed(6))],
    [Number(b.lng.toFixed(6)), Number(b.lat.toFixed(6))],
  ];
}

function dedupeCoords(coords: Array<[number, number]>): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const pt of coords) {
    const prev = out[out.length - 1];
    if (!prev || Math.abs(prev[0] - pt[0]) > 1e-5 || Math.abs(prev[1] - pt[1]) > 1e-5) {
      out.push(pt);
    }
  }
  return out;
}

/** Mode-specific calibrated duration in seconds (includes 90s unlock+dock overhead for Citi Bike). */
export function streetDurationSeconds(
  distanceMeters: number,
  mode: StreetRouteMode,
  includeBikeDockOverhead = true
): number {
  if (distanceMeters <= 10) return 15;
  if (mode === 'walk') {
    return Math.max(45, Math.round(distanceMeters / 1.305));
  }
  const overhead = includeBikeDockOverhead ? 90 : 0;
  if (mode === 'ebike') {
    // 2025-2026 NYC 15 mph e-bike cap (~4.85 m/s net with signals)
    return Math.max(120, Math.round(distanceMeters / 4.85) + overhead);
  }
  // Classic Citi Bike (~3.85 m/s net with signals)
  return Math.max(120, Math.round(distanceMeters / 3.85) + overhead);
}

/** 2025-2026 Citi Bike member estimate: $0 Classic (<=45m), ~$0.24/min E-Bike capped at $4.80. */
export function estimateCitiBikeCostUsd(
  variant: 'classic' | 'ebike',
  rideMinutes: number
): number {
  if (variant === 'classic') return 0;
  const raw = Math.max(1, rideMinutes) * 0.24;
  return Number(Math.min(4.8, raw).toFixed(2));
}

/**
 * GBFS Micromobility Dock Gating score G(e) = g_pick * g_drop.
 * Strictly blocks empty pickup docks (0 bikes) and full dropoff docks (0 docks).
 */
export function evaluateDockGate(
  pickup: BikeDock,
  dropoff: BikeDock,
  variant?: 'classic' | 'ebike'
): DockGateResult {
  if (pickup.isRenting === false || dropoff.isReturning === false) {
    return { gateScore: 0, gPick: 0, gDrop: 0, feasible: false };
  }
  const availableBikes =
    variant === 'ebike'
      ? pickup.ebikesAvailable
      : variant === 'classic'
        ? pickup.bikesAvailable
        : pickup.bikesAvailable + pickup.ebikesAvailable;

  const gPick =
    availableBikes <= 0 ? 0 : availableBikes === 1 ? 0.45 : availableBikes === 2 ? 0.8 : 1.0;
  const gDrop =
    dropoff.docksAvailable <= 0
      ? 0
      : dropoff.docksAvailable === 1
        ? 0.45
        : dropoff.docksAvailable === 2
          ? 0.8
          : 1.0;
  const gateScore = Number((gPick * gDrop).toFixed(2));
  return {
    gateScore,
    gPick,
    gDrop,
    feasible: gateScore >= 0.4,
  };
}

function buildStepsFromWaypoints(
  waypoints: Array<{ coord: Coordinates; label?: string }>,
  mode: StreetRouteMode,
  bridgeUsed?: BridgePortal
): StreetManeuver[] {
  const steps: StreetManeuver[] = [];
  const verb = mode === 'walk' ? 'Walk' : mode === 'ebike' ? 'Ride e-bike' : 'Bike';
  for (let i = 0; i < waypoints.length - 1; i++) {
    const from = waypoints[i].coord;
    const to = waypoints[i + 1].coord;
    const dist = estimateStreetDistanceMeters(from, to);
    if (dist < 15) continue;
    const dir = cardinalDirection(bearingDegrees(from, to));
    const sec = streetDurationSeconds(dist, mode, false);
    const label = waypoints[i + 1].label;
    let instruction: string;
    if (label) {
      instruction = `${verb} ${dir} via ${label}`;
    } else if (i === 0) {
      instruction = `Head ${dir}`;
    } else if (i === waypoints.length - 2) {
      instruction = `Continue ${dir} to destination`;
    } else {
      instruction = `Turn and continue ${dir}`;
    }
    steps.push({
      instruction,
      streetName: label ?? (bridgeUsed && i === 1 ? bridgeUsed.name : undefined),
      distanceMeters: dist,
      durationSec: sec,
      coordinate: [Number(from.lng.toFixed(6)), Number(from.lat.toFixed(6))],
      type: label ? 'bridge' : i === 0 ? 'depart' : 'turn',
    });
  }
  if (steps.length === 0 && waypoints.length >= 2) {
    const from = waypoints[0].coord;
    const to = waypoints[waypoints.length - 1].coord;
    const dist = Math.max(20, estimateStreetDistanceMeters(from, to));
    steps.push({
      instruction: `${verb} ${cardinalDirection(bearingDegrees(from, to))}`,
      distanceMeters: dist,
      durationSec: streetDurationSeconds(dist, mode, false),
      coordinate: [Number(from.lng.toFixed(6)), Number(from.lat.toFixed(6))],
      type: 'depart',
    });
  }
  return steps;
}

function isCentralParkCrossing(a: Coordinates, b: Coordinates): boolean {
  const inParkBand = (c: Coordinates) => c.lat >= 40.764 && c.lat <= 40.802;
  if (!inParkBand(a) && !inParkBand(b)) return false;
  return segmentIntersectsPolyline(a, b, CENTRAL_PARK_AXIS_LINE);
}

/**
 * Deterministic, offline-first Phase 1 NYC street & bike router (<1 ms per leg).
 */
export function computeOfflineStreetLeg(params: {
  key: string;
  mode: StreetRouteMode;
  from: Coordinates;
  to: Coordinates;
  /** Avoid stairs / step-free preference */
  avoidStairs?: boolean;
  /** Optional minutes since midnight (0..1439) or derived from departureUnixSeconds. */
  timeMinutes?: number;
  departureUnixSeconds?: number;
  /** Optional city configuration key (defaults to 'nyc'). */
  cityId?: string;
}): StreetLegHydrationResult {
  const { key, mode, from, to, avoidStairs, timeMinutes, departureUnixSeconds, cityId } = params;
  const effectiveMin =
    timeMinutes !== undefined
      ? timeMinutes
      : departureUnixSeconds !== undefined
        ? getNycMinutesSinceMidnight(departureUnixSeconds)
        : 12 * 60;
  const hour = Math.floor((((effectiveMin % 1440) + 1440) % 1440) / 60);

  const barrierCheck = segmentsCrossBarrier(from, to, cityId);

  // 1. Water Barrier Handling
  if (barrierCheck.blocked && barrierCheck.barrier) {
    const barrier = barrierCheck.barrier;

    if (barrier === 'hudson_river') {
      const maxLat = Math.max(from.lat, to.lat);
      if (maxLat < 40.825) {
        return {
          key,
          status: 'no_path',
          provider: 'fallback_grid',
          distanceMeters: 0,
          durationSec: 0,
          coordinates: [],
          steps: [],
          advisory:
            'No pedestrian or bike crossing across Lower/Midtown Hudson River (use PATH, Ferry, or NJ Transit).',
        };
      }
    }

    let candidates = getCityBridgePortals(cityId).filter((p) => {
      if (p.barrier !== barrier) return false;
      if (mode !== 'walk' && !p.allowsBike) return false;
      if (p.openHour !== undefined && p.closeHour !== undefined) {
        if (hour < p.openHour || hour >= p.closeHour) return false;
      }
      return true;
    });

    if (avoidStairs) {
      const stepFree = candidates.filter((p) => !p.hasStairs);
      if (stepFree.length > 0) {
        candidates = stepFree;
      }
    }

    if (candidates.length === 0) {
      return {
        key,
        status: 'no_path',
        provider: 'fallback_grid',
        distanceMeters: 0,
        durationSec: 0,
        coordinates: [],
        steps: [],
        advisory: `No open ${mode === 'walk' ? 'pedestrian' : 'bike'} bridge available right now.`,
      };
    }

    let bestBridge: BridgePortal | null = null;
    let bestEntry: Coordinates = candidates[0].walkA;
    let bestExit: Coordinates = candidates[0].walkB;
    let bestTotalDist = Infinity;

    for (const portal of candidates) {
      const pA = mode === 'walk' ? portal.walkA : portal.bikeA;
      const pB = mode === 'walk' ? portal.walkB : portal.bikeB;

      const distAB =
        estimateStreetDistanceMeters(from, pA) +
        portal.spanMeters +
        estimateStreetDistanceMeters(pB, to);
      const distBA =
        estimateStreetDistanceMeters(from, pB) +
        portal.spanMeters +
        estimateStreetDistanceMeters(pA, to);

      if (distAB <= distBA && distAB < bestTotalDist) {
        bestTotalDist = distAB;
        bestBridge = portal;
        bestEntry = pA;
        bestExit = pB;
      } else if (distBA < distAB && distBA < bestTotalDist) {
        bestTotalDist = distBA;
        bestBridge = portal;
        bestEntry = pB;
        bestExit = pA;
      }
    }

    if (!bestBridge) {
      return {
        key,
        status: 'no_path',
        provider: 'fallback_grid',
        distanceMeters: 0,
        durationSec: 0,
        coordinates: [],
        steps: [],
      };
    }

    const leg1Coords = buildLocalPolyline(from, bestEntry);
    const bridgeCoords: Array<[number, number]> = [
      [bestEntry.lng, bestEntry.lat],
      [bestBridge.midSpan.lng, bestBridge.midSpan.lat],
      [bestExit.lng, bestExit.lat],
    ];
    const leg3Coords = buildLocalPolyline(bestExit, to);
    const coords = dedupeCoords([...leg1Coords, ...bridgeCoords, ...leg3Coords]);

    const totalDistance = Math.round(bestTotalDist);
    const durationSec = streetDurationSeconds(totalDistance, mode, true);
    const steps = buildStepsFromWaypoints(
      [
        { coord: from },
        { coord: bestEntry, label: `${bestBridge.name} approach` },
        { coord: bestExit, label: bestBridge.name },
        { coord: to },
      ],
      mode,
      bestBridge
    );
    const advisory =
      mode === 'walk'
        ? bestBridge.walkAdvisory ?? `Crosses ${bestBridge.name}.`
        : bestBridge.bikeAdvisory ?? `Crosses ${bestBridge.name}.`;

    return {
      key,
      status: 'fallback',
      provider: 'fallback_grid',
      distanceMeters: totalDistance,
      durationSec,
      coordinates: coords,
      steps,
      advisory,
    };
  }

  // 2. Central Park Crossing (bike-legal drives & 1 AM-6 AM pedestrian curfew)
  if (isCentralParkCrossing(from, to)) {
    const isParkCurfew = hour >= 1 && hour < 6;
    const allowedCrossings = CENTRAL_PARK_TRANSVERSE_CROSSINGS.filter((c) => {
      if (mode !== 'walk') return c.bikeLegal;
      if (isParkCurfew) return !c.bikeLegal;
      return true;
    });

    if (allowedCrossings.length > 0 && (mode !== 'walk' || isParkCurfew)) {
      let bestCross = allowedCrossings[0];
      let bestEntry = bestCross.west;
      let bestExit = bestCross.east;
      let bestDist = Infinity;

      for (const cross of allowedCrossings) {
        const span = haversineMeters(cross.west, cross.east) * 1.08;
        const dWE =
          estimateStreetDistanceMeters(from, cross.west) +
          span +
          estimateStreetDistanceMeters(cross.east, to);
        const dEW =
          estimateStreetDistanceMeters(from, cross.east) +
          span +
          estimateStreetDistanceMeters(cross.west, to);
        if (dWE <= dEW && dWE < bestDist) {
          bestDist = dWE;
          bestCross = cross;
          bestEntry = cross.west;
          bestExit = cross.east;
        } else if (dEW < dWE && dEW < bestDist) {
          bestDist = dEW;
          bestCross = cross;
          bestEntry = cross.east;
          bestExit = cross.west;
        }
      }

      const leg1 = buildLocalPolyline(from, bestEntry);
      const midPts: Array<[number, number]> = bestCross.mid
        ? [
            [bestEntry.lng, bestEntry.lat],
            [bestCross.mid.lng, bestCross.mid.lat],
            [bestExit.lng, bestExit.lat],
          ]
        : [
            [bestEntry.lng, bestEntry.lat],
            [bestExit.lng, bestExit.lat],
          ];
      const leg3 = buildLocalPolyline(bestExit, to);
      const coords = dedupeCoords([...leg1, ...midPts, ...leg3]);
      const totalDistance = Math.round(bestDist);
      const advisory =
        mode !== 'walk'
          ? `Uses ${bestCross.name} (Central Park Drive is 1-way counterclockwise; bikes prohibited on footpaths).`
          : `Central Park closed 1 AM–6 AM — routed via ${bestCross.name}.`;

      return {
        key,
        status: 'fallback',
        provider: 'fallback_grid',
        distanceMeters: totalDistance,
        durationSec: streetDurationSeconds(totalDistance, mode, true),
        coordinates: coords,
        steps: buildStepsFromWaypoints(
          [
            { coord: from },
            { coord: bestEntry },
            { coord: bestExit, label: bestCross.name },
            { coord: to },
          ],
          mode
        ),
        advisory,
      };
    }
  }

  // 3. Standard Urban Street / Manhattan 29-degree Rotated Grid Routing
  const distanceMeters = estimateStreetDistanceMeters(from, to);
  const coords = buildLocalPolyline(from, to);
  const waypoints = coords.map(([lng, lat]) => ({ coord: { lat, lng } }));
  return {
    key,
    status: 'fallback',
    provider: 'fallback_grid',
    distanceMeters,
    durationSec: streetDurationSeconds(distanceMeters, mode, true),
    coordinates: coords,
    steps: buildStepsFromWaypoints(waypoints, mode),
  };
}

/**
 * Canonical cache key shared by Browser IndexedDB LRU and Cloudflare Edge Cache.
 */
export function makeStreetLegCacheKey(params: {
  mode: StreetRouteMode;
  from: Coordinates;
  to: Coordinates;
  fromSnapId?: string;
  toSnapId?: string;
  avoidStairs?: boolean;
}): string {
  const fromPart = params.fromSnapId
    ? `id:${params.fromSnapId}`
    : `${params.from.lat.toFixed(4)},${params.from.lng.toFixed(4)}`;
  const toPart = params.toSnapId
    ? `id:${params.toSnapId}`
    : `${params.to.lat.toFixed(4)},${params.to.lng.toFixed(4)}`;
  const stairs = params.avoidStairs ? ':nostairs' : '';
  return `${params.mode}:${fromPart}->${toPart}${stairs}`;
}

export function getCacheKeyForStreetLeg(leg: StreetLegSpec): string {
  return makeStreetLegCacheKey({
    mode: leg.mode,
    from: leg.fromCoord,
    to: leg.toCoord,
    fromSnapId: leg.fromSnapId,
    toSnapId: leg.toSnapId,
    avoidStairs: leg.avoidStairs,
  });
}

function applyHydrationToStreetLeg(
  leg: StreetLegSpec,
  hydration: StreetLegHydrationResult,
  departureTime: number
): StreetLegSpec {
  const durationSec = Math.max(60, Math.round(hydration.durationSec));
  const isRealProvider = hydration.provider !== 'fallback_grid';
  const bikeMinutes = Math.max(1, Math.round(durationSec / 60));
  return {
    ...leg,
    departureTime,
    arrivalTime: departureTime + durationSec,
    durationSeconds: durationSec,
    distanceMeters:
      hydration.distanceMeters > 0 ? hydration.distanceMeters : leg.distanceMeters,
    coordinates:
      hydration.coordinates.length >= 2 ? hydration.coordinates : leg.coordinates,
    steps: hydration.steps.length > 0 ? hydration.steps : leg.steps,
    hydrationStatus: isRealProvider ? 'snapped' : 'offline',
    streetProvider: hydration.provider,
    advisory: hydration.advisory ?? leg.advisory,
    estimatedCostUsd:
      leg.mode === 'walk'
        ? leg.estimatedCostUsd
        : estimateCitiBikeCostUsd(leg.bikeVariant ?? (leg.mode === 'ebike' ? 'ebike' : 'classic'), bikeMinutes),
  };
}

export interface ReconcileStreetLegsResult {
  itinerary: MultimodalItinerary | null;
  missedFirstTransitBoard: boolean;
  requiredReadyTimestamp?: number;
}

/**
 * ETA Re-Snap Protocol for `MultimodalItinerary`:
 * - If any hydrated street leg returns `no_path`, prunes the itinerary (`null`).
 * - Updates street leg geometries, maneuvers, durations, and Citi Bike cost.
 * - Cascades updated arrival time into transit segments; if required ready time exceeds
 *   first transit boarding time (+15s tolerance), calls optional `resnapTransitLeg` callback
 *   (or flags `missedFirstTransitBoard` so the caller can re-query WASM RAPTOR).
 */
export function reconcileStreetLegsWithItinerary(
  itinerary: MultimodalItinerary,
  hydratedByKey: Record<string, StreetLegHydrationResult>,
  options?: {
    resnapTransitLeg?: (req: TransitResnapRequest) => TransitResnapResponse | null;
    routeLabelResolver?: (routeId: number) => string;
  }
): ReconcileStreetLegsResult {
  // Handle pure direct active legs (Direct Walk / Citi Bike / E-Bike)
  if (itinerary.directLeg) {
    const key = getCacheKeyForStreetLeg(itinerary.directLeg);
    const h = hydratedByKey[key];
    if (h?.status === 'no_path') {
      return { itinerary: null, missedFirstTransitBoard: false };
    }
    const nextDirect = h
      ? applyHydrationToStreetLeg(itinerary.directLeg, h, itinerary.directLeg.departureTime)
      : itinerary.directLeg;
    const durMin = Math.max(1, Math.round(nextDirect.durationSeconds / 60));
    const walkMin = nextDirect.mode === 'walk' ? durMin : 0;
    const bikeMin = nextDirect.mode !== 'walk' ? durMin : 0;
    return {
      missedFirstTransitBoard: false,
      itinerary: {
        ...itinerary,
        directLeg: nextDirect,
        departureTime: nextDirect.departureTime,
        arrivalTime: nextDirect.arrivalTime,
        durationSeconds: nextDirect.durationSeconds,
        durationMinutes: durMin,
        totalWalkMinutes: walkMin,
        totalBikeMinutes: bikeMin,
        estimatedCostUsd: nextDirect.estimatedCostUsd ?? itinerary.estimatedCostUsd,
        hydrationState:
          h && h.provider !== 'fallback_grid'
            ? 'snapped'
            : h
              ? 'offline'
              : itinerary.hydrationState,
      },
    };
  }

  let anySnapped = false;
  let anyOffline = false;
  let nextAccess = itinerary.accessLeg;
  let nextEgress = itinerary.egressLeg;
  const nextTransfers = { ...(itinerary.transferStreetLegs ?? {}) };

  if (nextAccess) {
    const key = getCacheKeyForStreetLeg(nextAccess);
    const h = hydratedByKey[key];
    if (h) {
      if (h.status === 'no_path') {
        return { itinerary: null, missedFirstTransitBoard: false };
      }
      if (h.provider !== 'fallback_grid') anySnapped = true;
      else anyOffline = true;
      nextAccess = applyHydrationToStreetLeg(nextAccess, h, nextAccess.departureTime);
    }
  }

  for (const [idxStr, tLeg] of Object.entries(nextTransfers)) {
    const key = getCacheKeyForStreetLeg(tLeg);
    const h = hydratedByKey[key];
    if (h) {
      if (h.status === 'no_path') {
        return { itinerary: null, missedFirstTransitBoard: false };
      }
      if (h.provider !== 'fallback_grid') anySnapped = true;
      else anyOffline = true;
      nextTransfers[Number(idxStr)] = applyHydrationToStreetLeg(
        tLeg,
        h,
        tLeg.departureTime
      );
    }
  }

  const nextSegments = itinerary.segments.map((s) => ({ ...s }));
  let cursor = nextAccess ? nextAccess.arrivalTime : itinerary.departureTime;
  let missedFirstTransitBoard = false;
  let requiredReadyTimestamp: number | undefined;
  let resnappedNote = itinerary.resnappedNote;

  for (let i = 0; i < nextSegments.length; i++) {
    const seg = nextSegments[i];
    if (seg.is_transfer) {
      const override = nextTransfers[i];
      const dur = override
        ? override.durationSeconds
        : Math.max(60, seg.arrival_time - seg.departure_time);
      seg.departure_time = cursor;
      seg.arrival_time = cursor + dur;
      if (override) {
        nextTransfers[i] = {
          ...override,
          departureTime: seg.departure_time,
          arrivalTime: seg.arrival_time,
        };
      }
      cursor = seg.arrival_time;
      continue;
    }

    if (cursor > seg.departure_time + 15) {
      if (i === 0 || requiredReadyTimestamp === undefined) {
        missedFirstTransitBoard = true;
        requiredReadyTimestamp = cursor;
      }
      const resnapped = options?.resnapTransitLeg?.({
        segment: seg,
        segmentIndex: i,
        requiredReadyTimestamp: cursor,
      });
      if (resnapped) {
        const shift = resnapped.departureTime - seg.departure_time;
        seg.departure_time = resnapped.departureTime;
        seg.arrival_time = resnapped.arrivalTime;
        if (!resnappedNote && shift >= 45) {
          const lineLabel = options?.routeLabelResolver
            ? options.routeLabelResolver(seg.route_id)
            : 'next departure';
          resnappedNote = `Updated to ${formatClockTimestamp(seg.departure_time)} (${lineLabel}) after street walk time`;
        }
      }
    }
    cursor = Math.max(cursor, seg.arrival_time);
  }

  if (nextEgress) {
    const key = getCacheKeyForStreetLeg(nextEgress);
    const h = hydratedByKey[key];
    if (h) {
      if (h.status === 'no_path') {
        return { itinerary: null, missedFirstTransitBoard };
      }
      if (h.provider !== 'fallback_grid') anySnapped = true;
      else anyOffline = true;
      nextEgress = applyHydrationToStreetLeg(nextEgress, h, cursor);
    } else {
      nextEgress = {
        ...nextEgress,
        departureTime: cursor,
        arrivalTime: cursor + nextEgress.durationSeconds,
      };
    }
    cursor = nextEgress.arrivalTime;
  }

  const startTime = nextAccess
    ? nextAccess.departureTime
    : nextSegments[0]?.departure_time ?? itinerary.departureTime;
  const finalArrival = nextEgress
    ? nextEgress.arrivalTime
    : nextSegments[nextSegments.length - 1]?.arrival_time ?? cursor;
  const totalSec = Math.max(60, finalArrival - startTime);
  const transferWalkMin = Object.values(nextTransfers)
    .filter((l) => l.mode === 'walk')
    .reduce((acc, l) => acc + Math.max(1, Math.round(l.durationSeconds / 60)), 0);
  const accessWalkMin =
    nextAccess?.mode === 'walk'
      ? Math.max(1, Math.round(nextAccess.durationSeconds / 60))
      : 0;
  const egressWalkMin =
    nextEgress?.mode === 'walk'
      ? Math.max(1, Math.round(nextEgress.durationSeconds / 60))
      : 0;
  const accessBikeMin =
    nextAccess && nextAccess.mode !== 'walk'
      ? Math.max(1, Math.round(nextAccess.durationSeconds / 60))
      : 0;
  const egressBikeMin =
    nextEgress && nextEgress.mode !== 'walk'
      ? Math.max(1, Math.round(nextEgress.durationSeconds / 60))
      : 0;

  return {
    missedFirstTransitBoard,
    requiredReadyTimestamp,
    itinerary: {
      ...itinerary,
      accessLeg: nextAccess,
      egressLeg: nextEgress,
      transferStreetLegs: nextTransfers,
      segments: nextSegments,
      departureTime: startTime,
      arrivalTime: finalArrival,
      durationSeconds: totalSec,
      durationMinutes: Math.max(1, Math.round(totalSec / 60)),
      totalWalkMinutes: accessWalkMin + transferWalkMin + egressWalkMin,
      totalBikeMinutes: accessBikeMin + egressBikeMin,
      estimatedCostUsd:
        (nextAccess?.estimatedCostUsd ?? 0) + (nextEgress?.estimatedCostUsd ?? 0) > 0
          ? Number(
              (
                (nextAccess?.estimatedCostUsd ?? 0) +
                (nextEgress?.estimatedCostUsd ?? 0)
              ).toFixed(2)
            )
          : itinerary.estimatedCostUsd,
      hydrationState: anySnapped
        ? 'snapped'
        : anyOffline
          ? 'offline'
          : itinerary.hydrationState,
      resnappedNote,
    },
  };
}
