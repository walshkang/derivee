import type { Coordinates } from '../types/streetRouting.ts';

const EARTH_RADIUS_M = 6_371_000;

/** Meters per degree of latitude (WGS84 spherical approximation). */
export const EARTH_M_PER_DEG_LAT = 111_320;

/** True Manhattan Commissioners' Plan avenue grid bearing (N29°E). */
export const MANHATTAN_GRID_BEARING = 29;

export function haversineMeters(a: Coordinates, b: Coordinates): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const h = sinLat * sinLat + Math.cos(lat1) * Math.cos(lat2) * sinLng * sinLng;
  return 2 * EARTH_RADIUS_M * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

export function bearingDegrees(a: Coordinates, b: Coordinates): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const toDeg = (rad: number) => (rad * 180) / Math.PI;
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const y = Math.sin(dLng) * Math.cos(lat2);
  const x =
    Math.cos(lat1) * Math.sin(lat2) -
    Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLng);
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

/**
 * Project local offsets (rightMeters, forwardMeters) rotated clockwise from true North into [lng, lat].
 */
export function localToLngLat(
  origin: Coordinates,
  rightMeters: number,
  forwardMeters: number,
  bearingDeg: number
): [number, number] {
  const rad = (bearingDeg * Math.PI) / 180;
  const sin = Math.sin(rad);
  const cos = Math.cos(rad);
  const eastM = forwardMeters * sin + rightMeters * cos;
  const northM = forwardMeters * cos - rightMeters * sin;
  const dLat = northM / EARTH_M_PER_DEG_LAT;
  const dLng =
    eastM / (EARTH_M_PER_DEG_LAT * Math.cos((origin.lat * Math.PI) / 180));
  return [
    Number((origin.lng + dLng).toFixed(6)),
    Number((origin.lat + dLat).toFixed(6)),
  ];
}

/** Manhattan street grid factor (~1.24x crow-flies) at ~4.7 km/h (~78 m/min). */
export function walkMinutes(distanceMeters: number): number {
  const streetMeters = distanceMeters * 1.24;
  return Math.max(1, Math.round(streetMeters / 78));
}

/** NYC Citi Bike average speed (~15.5 km/h including signals + 1.5m unlock/dock). */
export function bikeMinutes(distanceMeters: number): number {
  const streetMeters = distanceMeters * 1.22;
  return Math.max(2, Math.round(streetMeters / 258 + 1.5));
}

export function formatClockMin(minutesSinceMidnight: number): string {
  const total = ((Math.round(minutesSinceMidnight) % 1440) + 1440) % 1440;
  const h24 = Math.floor(total / 60);
  const m = total % 60;
  const suffix = h24 >= 12 ? 'PM' : 'AM';
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${String(m).padStart(2, '0')} ${suffix}`;
}

export function getNycMinutesSinceMidnight(unixSeconds?: number): number {
  const d = unixSeconds !== undefined ? new Date(unixSeconds * 1000) : new Date();
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(d);
    const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? '12') % 24;
    const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
    if (Number.isFinite(hour) && Number.isFinite(minute)) {
      return hour * 60 + minute;
    }
  } catch {
    // Fall through to local clock below.
  }
  return d.getHours() * 60 + d.getMinutes();
}

export function formatClockTimestamp(unixSeconds: number): string {
  return formatClockMin(getNycMinutesSinceMidnight(unixSeconds));
}
