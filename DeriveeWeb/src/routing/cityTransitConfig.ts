import { MANHATTAN_GRID_BEARING } from './geoMath.ts';
import type { TrainCarZone } from '../types/streetRouting.ts';

export interface CityConsistZone {
  id: TrainCarZone;
  label: string;
  cars: string;
}

export interface CityBounds {
  minLat: number;
  maxLat: number;
  minLng: number;
  maxLng: number;
}

/**
 * Multi-city transit configuration boundary (Merge Plan v2, Section 2.4 / R3).
 * NYC-specific geometry, consist lengths, and bounding boxes live here rather than
 * in city-agnostic core modules. Non-NYC cities fall back cleanly to `DEFAULT_TRANSIT_CONFIG`.
 */
export interface CityTransitConfig {
  cityId: string;
  gridBearingDeg: number;
  bounds?: CityBounds;
  defaultConsistZones: CityConsistZone[];
  consistZonesByRoute: Record<string, CityConsistZone[]>;
  consistZonesByPrefix: Array<{ prefix: string; zones: CityConsistZone[] }>;
}

const TEN_CAR_ZONES: CityConsistZone[] = [
  { id: 'front', label: 'Front', cars: '1–3' },
  { id: 'middle', label: 'Middle', cars: '4–7' },
  { id: 'rear', label: 'Rear', cars: '8–10' },
];

const EIGHT_CAR_ZONES: CityConsistZone[] = [
  { id: 'front', label: 'Front', cars: '1–2' },
  { id: 'middle', label: 'Middle', cars: '3–6' },
  { id: 'rear', label: 'Rear', cars: '7–8' },
];

const ELEVEN_CAR_ZONES: CityConsistZone[] = [
  { id: 'front', label: 'Front', cars: '1–3' },
  { id: 'middle', label: 'Middle', cars: '4–8' },
  { id: 'rear', label: 'Rear', cars: '9–11' },
];

const FIVE_CAR_ZONES: CityConsistZone[] = [
  { id: 'front', label: 'Front', cars: '1–2' },
  { id: 'middle', label: 'Middle', cars: '3' },
  { id: 'rear', label: 'Rear', cars: '4–5' },
];

const FOUR_CAR_ZONES: CityConsistZone[] = [
  { id: 'front', label: 'Front', cars: '1' },
  { id: 'middle', label: 'Middle', cars: '2–3' },
  { id: 'rear', label: 'Rear', cars: '4' },
];

export const NYC_TRANSIT_CONFIG: CityTransitConfig = {
  cityId: 'nyc',
  gridBearingDeg: MANHATTAN_GRID_BEARING,
  bounds: {
    minLat: 40.45,
    maxLat: 41.05,
    minLng: -74.35,
    maxLng: -73.6,
  },
  defaultConsistZones: TEN_CAR_ZONES,
  consistZonesByRoute: {
    G: FIVE_CAR_ZONES,
    '7': ELEVEN_CAR_ZONES,
    '7X': ELEVEN_CAR_ZONES,
    S: FOUR_CAR_ZONES,
    GS: FOUR_CAR_ZONES,
    FS: FOUR_CAR_ZONES,
    H: FOUR_CAR_ZONES,
    '42S': FOUR_CAR_ZONES,
    RS: FOUR_CAR_ZONES,
    L: EIGHT_CAR_ZONES,
    C: EIGHT_CAR_ZONES,
    J: EIGHT_CAR_ZONES,
    M: EIGHT_CAR_ZONES,
    Z: EIGHT_CAR_ZONES,
  },
  consistZonesByPrefix: [
    { prefix: 'PATH', zones: EIGHT_CAR_ZONES },
    { prefix: 'LIRR', zones: EIGHT_CAR_ZONES },
    { prefix: 'MNR', zones: EIGHT_CAR_ZONES },
  ],
};

export const DEFAULT_TRANSIT_CONFIG: CityTransitConfig = {
  cityId: 'default',
  gridBearingDeg: 0,
  defaultConsistZones: [
    { id: 'front', label: 'Front', cars: 'front' },
    { id: 'middle', label: 'Middle', cars: 'middle' },
    { id: 'rear', label: 'Rear', cars: 'rear' },
  ],
  consistZonesByRoute: {},
  consistZonesByPrefix: [],
};

const CITY_CONFIG_BY_ID: Record<string, CityTransitConfig> = {
  nyc: NYC_TRANSIT_CONFIG,
};

export function getCityTransitConfig(cityId?: string): CityTransitConfig {
  if (!cityId) return NYC_TRANSIT_CONFIG;
  return CITY_CONFIG_BY_ID[cityId.trim().toLowerCase()] ?? DEFAULT_TRANSIT_CONFIG;
}

export function isValidCoordForCity(
  lat: unknown,
  lng: unknown,
  cityId?: string
): boolean {
  if (
    typeof lat !== 'number' ||
    typeof lng !== 'number' ||
    !Number.isFinite(lat) ||
    !Number.isFinite(lng)
  ) {
    return false;
  }
  const bounds = getCityTransitConfig(cityId).bounds;
  if (!bounds) {
    return lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;
  }
  return (
    lat >= bounds.minLat &&
    lat <= bounds.maxLat &&
    lng >= bounds.minLng &&
    lng <= bounds.maxLng
  );
}
