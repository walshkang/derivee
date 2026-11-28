import type { RoutingSegment, StopItem } from '../types/routing.ts';
import type { EquipmentOutage } from '../types/streetRouting.ts';

/**
 * Normalize MTA station names (e.g. "Times Sq-42 St", "Atlantic Av-Barclays Ctr",
 * "W 4 St-Wash Sq") so live `nyct_ene.json` records reliably match `stops.json`.
 */
export function normalizeStationKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/–|—|-|\//g, ' ')
    .replace(/\b(station|ave|av|st|sq|pk|pkwy|blvd|hts|ctr|center|terminal)\b/g, (m) => {
      if (m === 'av') return 'ave';
      if (m === 'ctr') return 'center';
      return m;
    })
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenizeNormalizedStation(norm: string): string[] {
  return norm.split(' ').filter((tok) => tok.length >= 2 && tok !== 'st');
}

export function matchStationNameToStops(
  rawStationName: string,
  stops: StopItem[]
): number[] {
  const normRaw = normalizeStationKey(rawStationName);
  if (!normRaw || stops.length === 0) return [];
  const rawTokens = tokenizeNormalizedStation(normRaw);
  const matched: number[] = [];

  for (const stop of stops) {
    const normStop = normalizeStationKey(stop.name);
    if (!normStop) continue;
    if (normStop === normRaw || normRaw.includes(normStop) || normStop.includes(normRaw)) {
      matched.push(stop.id);
      continue;
    }
    if (rawTokens.length >= 2) {
      const stopTokens = new Set(tokenizeNormalizedStation(normStop));
      let overlap = 0;
      for (const t of rawTokens) {
        if (stopTokens.has(t)) overlap++;
      }
      if (overlap >= Math.min(2, rawTokens.length) && overlap >= rawTokens.length - 1) {
        matched.push(stop.id);
      }
    }
  }
  return matched;
}

/**
 * Parse raw MTA Elevator & Escalator Equipment Status (`nyct_ene.json`) entries
 * into normalized active outage objects.
 */
export function parseMtaEquipmentOutages(
  rawList: unknown,
  stops: StopItem[] = []
): EquipmentOutage[] {
  if (!Array.isArray(rawList)) return [];
  const out: EquipmentOutage[] = [];

  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const isActive = String(rec.isactive ?? 'Y').toUpperCase();
    if (isActive === 'N' || isActive === 'FALSE') continue;

    const eqType = String(rec.equipmenttype ?? '').toUpperCase();
    if (eqType !== 'EL' && eqType !== 'ES') continue;

    const stationName = String(rec.station ?? '').trim();
    if (!stationName) continue;

    const normalizedStation = normalizeStationKey(stationName);
    const matchedStopIds = stops.length > 0 ? matchStationNameToStops(stationName, stops) : [];

    const est =
      typeof rec.estimatedreturntoservice === 'string' &&
      rec.estimatedreturntoservice.trim()
        ? rec.estimatedreturntoservice.trim()
        : null;

    out.push({
      equipmentId: String(rec.equipment ?? `${stationName}-${eqType}-${out.length}`),
      stationName,
      normalizedStation,
      borough: String(rec.borough ?? 'NYC'),
      equipmentType: eqType,
      serving: String(rec.serving ?? 'Mezzanine to Platform').trim(),
      reason: String(rec.reason ?? 'Maintenance').trim(),
      estimatedReturn: est,
      matchedStopIds,
    });
  }

  return out;
}

/**
 * Resolve elevator/escalator outages affecting any stop on an itinerary's transit segments.
 * Falls back cleanly to normalized station name matching if `matchedStopIds` was not pre-populated.
 */
export function findOutagesForItinerary(
  segments: RoutingSegment[],
  stopsMap: Map<number, StopItem>,
  outages: EquipmentOutage[],
  options?: { includeEscalators?: boolean }
): EquipmentOutage[] {
  if (!outages || outages.length === 0 || segments.length === 0) return [];

  const stopIds = new Set<number>();
  const normalizedNames = new Set<string>();
  for (const seg of segments) {
    stopIds.add(seg.board_stop_id);
    stopIds.add(seg.exit_stop_id);
    const b = stopsMap.get(seg.board_stop_id);
    const e = stopsMap.get(seg.exit_stop_id);
    if (b) normalizedNames.add(normalizeStationKey(b.name));
    if (e) normalizedNames.add(normalizeStationKey(e.name));
  }

  const includeEs = options?.includeEscalators ?? false;
  const seenEq = new Set<string>();
  const relevant: EquipmentOutage[] = [];

  for (const o of outages) {
    if (!includeEs && o.equipmentType !== 'EL') continue;
    if (seenEq.has(o.equipmentId)) continue;

    const hitById = o.matchedStopIds.some((id) => stopIds.has(id));
    const hitByName =
      !hitById &&
      o.normalizedStation.length > 0 &&
      Array.from(normalizedNames).some(
        (sn) =>
          sn === o.normalizedStation ||
          sn.includes(o.normalizedStation) ||
          o.normalizedStation.includes(sn)
      );

    if (hitById || hitByName) {
      seenEq.add(o.equipmentId);
      relevant.push(o);
    }
  }

  return relevant;
}

export function findOutagesForStop(
  stopId: number | undefined,
  stopName: string | undefined,
  outages: EquipmentOutage[]
): EquipmentOutage[] {
  if (!outages || outages.length === 0) return [];
  const norm = stopName ? normalizeStationKey(stopName) : '';
  return outages.filter((o) => {
    if (o.equipmentType !== 'EL') return false;
    if (stopId !== undefined && o.matchedStopIds.includes(stopId)) return true;
    if (norm && o.normalizedStation) {
      return (
        norm === o.normalizedStation ||
        norm.includes(o.normalizedStation) ||
        o.normalizedStation.includes(norm)
      );
    }
    return false;
  });
}
