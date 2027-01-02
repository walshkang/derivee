export const BUNCH_SUPPRESS_PX = 18;
export const BUNCH_RESTORE_PX = 26;

export interface CullableVehicle {
  id: string;
  lat: number;
  lon: number;
}

/**
 * Pure Web Mercator projection to pixel coordinates at a given zoom (512px tile base,
 * matching MapLibre GL JS). Keeps bunching-hysteresis culling pure and unit-testable.
 */
export function projectToMercatorPx(
  lat: number,
  lon: number,
  zoom: number
): { x: number; y: number } {
  const worldSize = 512 * Math.pow(2, zoom);
  const clampedLat = Math.max(-85.051129, Math.min(85.051129, lat));
  const sinLat = Math.sin((clampedLat * Math.PI) / 180);
  const x = ((lon + 180) / 360) * worldSize;
  const y =
    (0.5 - Math.log((1 + sinLat) / (1 - sinLat)) / (4 * Math.PI)) * worldSize;
  return { x, y };
}

export interface HysteresisCullResult<T extends CullableVehicle> {
  visible: T[];
  suppressedIds: Set<string>;
}

/**
 * Stateful screen-space distance-hysteresis bunching culler for non-selected hero vehicles.
 * - Previously visible vehicles are suppressed only when closer than `suppressPx` (18 px).
 * - Previously suppressed vehicles are restored only once farther than `restorePx` (26 px).
 * - Deterministic `id`-sorted leader prevents oscillation/flicker during 60 fps interpolation.
 */
export function applyHeroBunchingHysteresis<T extends CullableVehicle>(
  vehicles: T[],
  prevSuppressedIds: Set<string>,
  zoom: number,
  suppressPx: number = BUNCH_SUPPRESS_PX,
  restorePx: number = BUNCH_RESTORE_PX
): HysteresisCullResult<T> {
  if (vehicles.length <= 1) {
    return { visible: vehicles, suppressedIds: new Set() };
  }

  const sorted = [...vehicles].sort((a, b) => a.id.localeCompare(b.id));
  const keptCoords: Array<{ x: number; y: number }> = [];
  const visible: T[] = [];
  const nextSuppressed = new Set<string>();

  for (const v of sorted) {
    const pt = projectToMercatorPx(v.lat, v.lon, zoom);
    const threshold = prevSuppressedIds.has(v.id) ? restorePx : suppressPx;
    let tooClose = false;

    for (let i = 0; i < keptCoords.length; i++) {
      const k = keptCoords[i];
      if (Math.hypot(pt.x - k.x, pt.y - k.y) < threshold) {
        tooClose = true;
        break;
      }
    }

    if (tooClose) {
      nextSuppressed.add(v.id);
    } else {
      keptCoords.push(pt);
      visible.push(v);
    }
  }

  return { visible, suppressedIds: nextSuppressed };
}
