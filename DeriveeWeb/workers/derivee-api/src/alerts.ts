import type {
  MtaAlertsFeedResponse,
  ServiceAlertItem,
} from '../../../src/api/contracts.ts';

const MTA_ALL_ALERTS_URL =
  'https://api-endpoint.mta.info/Dataservice/mtagtfsfeeds/camsys%2Fall-alerts.json';
const MTA_SUBWAY_ALERTS_URL =
  'https://api-endpoint.mta.info/Dataservice/mtagtfsfeeds/camsys%2Fsubway-alerts.json';

export const ALERTS_CACHE_KEY_URL = 'https://cache.derivee.internal/live/mta-alerts';
export const ALERTS_CACHE_CONTROL = 'public, max-age=60, stale-while-revalidate=120';

interface RawTranslation {
  text?: string;
  language?: string;
}

interface RawActivePeriod {
  start?: number;
  end?: number;
}

interface RawInformedEntity {
  agency_id?: string;
  route_id?: string;
}

interface RawMercuryAlert {
  alert_type?: string;
}

interface RawAlertEntity {
  id?: string;
  alert?: {
    active_period?: RawActivePeriod[];
    informed_entity?: RawInformedEntity[];
    header_text?: { translation?: RawTranslation[] };
    description_text?: { translation?: RawTranslation[] };
    'transit_realtime.mercury_alert'?: RawMercuryAlert;
  };
}

function cleanAlertCopy(raw: string): string {
  return raw
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

function pickPlainEnglish(translations?: RawTranslation[]): string {
  if (!Array.isArray(translations) || translations.length === 0) return '';
  const enPlain = translations.find(
    (t) => t.language === 'en' && typeof t.text === 'string' && t.text.trim().length > 0
  );
  if (enPlain?.text) return cleanAlertCopy(enPlain.text);
  const first = translations.find(
    (t) => typeof t.text === 'string' && t.text.trim().length > 0
  );
  return first?.text ? cleanAlertCopy(first.text) : '';
}

function classifyAlert(
  alertType: string,
  headerText: string
): { effect: string; severity: ServiceAlertItem['severity'] } {
  const combined = `${alertType} ${headerText}`;
  if (/part\s+suspended/i.test(combined)) {
    return { effect: 'part_suspended', severity: 'severe' };
  }
  if (
    /\bsuspended\b/i.test(alertType) ||
    /\bservice\s+is\s+suspended\b/i.test(headerText) ||
    /\bno\s+\[?[A-Z0-9]+\]?\s+trains\s+running\b/i.test(headerText)
  ) {
    return { effect: 'suspended', severity: 'severe' };
  }
  if (/stops?\s+skipped|skipping|bypassing|not\s+stopping|do\s+not\s+stop/i.test(combined)) {
    return { effect: 'skipped_stops', severity: 'warning' };
  }
  if (/reroute|detour|express\s+to\s+local|local\s+to\s+express|running\s+on\s+the/i.test(combined)) {
    return { effect: 'reroute', severity: 'warning' };
  }
  if (/delay|cancell?ation|reduced\s+service|slower\s+speeds|wait\s+time/i.test(combined)) {
    return { effect: 'delays', severity: 'warning' };
  }
  return { effect: 'advisory', severity: 'info' };
}

function isWithinDisplayWindow(
  periods: RawActivePeriod[] | undefined,
  nowEpochSec: number
): boolean {
  if (!Array.isArray(periods) || periods.length === 0) return true;
  const horizonSec = 18 * 3600;
  return periods.some((p) => {
    const start = typeof p.start === 'number' ? p.start : 0;
    const end = typeof p.end === 'number' ? p.end : Number.POSITIVE_INFINITY;
    return nowEpochSec <= end && nowEpochSec + horizonSec >= start;
  });
}

/**
 * Parse keyless MTA GTFS-RT Alerts JSON (`camsys/all-alerts.json` or `subway-alerts.json`)
 * into normalized, deduplicated `ServiceAlertItem[]`.
 */
export function parseMtaAlertsJson(
  rawJson: unknown,
  nowEpochSec: number = Math.floor(Date.now() / 1000)
): ServiceAlertItem[] {
  if (!rawJson || typeof rawJson !== 'object') return [];
  const entities = (rawJson as { entity?: RawAlertEntity[] }).entity;
  if (!Array.isArray(entities)) return [];

  const parsed: ServiceAlertItem[] = [];
  const seenKeys = new Set<string>();

  for (const entity of entities) {
    const alert = entity?.alert;
    if (!alert) continue;

    const periods = alert.active_period;
    if (!isWithinDisplayWindow(periods, nowEpochSec)) continue;

    const header = pickPlainEnglish(alert.header_text?.translation);
    if (!header) continue;

    const description = pickPlainEnglish(alert.description_text?.translation) || undefined;
    const alertType = (alert['transit_realtime.mercury_alert']?.alert_type ?? 'Service Advisory').trim();

    const routeSet = new Set<string>();
    for (const ie of alert.informed_entity ?? []) {
      const route = ie.route_id?.trim().toUpperCase();
      if (route) routeSet.add(route);
    }
    if (routeSet.size === 0) continue;

    const routeIds = [...routeSet].sort();
    const dedupeKey = `${routeIds.join(',')}:${header.slice(0, 96)}`;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);

    const { effect, severity } = classifyAlert(alertType, header);
    const firstPeriod = Array.isArray(periods) && periods.length > 0 ? periods[0] : undefined;

    parsed.push({
      id: entity.id || `mta-alert-${parsed.length + 1}`,
      routeIds,
      header,
      description,
      severity,
      effect,
      activePeriodStart: typeof firstPeriod?.start === 'number' ? firstPeriod.start : undefined,
      activePeriodEnd: typeof firstPeriod?.end === 'number' ? firstPeriod.end : undefined,
    });
  }

  return parsed;
}

function getDefaultEdgeCache(): Cache | null {
  try {
    return (caches as unknown as { default?: Cache })?.default ?? null;
  } catch {
    return null;
  }
}

async function fetchAlertsJson(
  url: string,
  fetchFn: typeof fetch,
  timeoutMs = 4200
): Promise<unknown | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetch live keyless MTA Service Alerts cached strictly via Cloudflare's `caches.default`
 * (`stale-while-revalidate`, zero KV, no isolate-only `Map`, no 8-feed fan-out).
 */
export async function getLiveMtaServiceAlerts(
  fetchFn: typeof fetch = fetch,
  options?: { bypassCache?: boolean; nowMs?: number }
): Promise<MtaAlertsFeedResponse> {
  const nowMs = options?.nowMs ?? Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const edgeCache = getDefaultEdgeCache();
  const cacheReq = new Request(ALERTS_CACHE_KEY_URL);

  if (!options?.bypassCache && edgeCache) {
    try {
      const hit = await edgeCache.match(cacheReq);
      if (hit) {
        return (await hit.json()) as MtaAlertsFeedResponse;
      }
    } catch {
      // Proceed to upstream fetch on cache read error
    }
  }

  const raw =
    (await fetchAlertsJson(MTA_ALL_ALERTS_URL, fetchFn)) ??
    (await fetchAlertsJson(MTA_SUBWAY_ALERTS_URL, fetchFn));

  if (!raw) {
    return {
      source: 'offline-fallback',
      updatedAt: nowMs,
      alerts: [],
    };
  }

  const payload: MtaAlertsFeedResponse = {
    source: 'live-mta-alerts',
    updatedAt: nowMs,
    alerts: parseMtaAlertsJson(raw, nowSec),
  };

  if (edgeCache) {
    try {
      await edgeCache.put(
        cacheReq,
        new Response(JSON.stringify(payload), {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Cache-Control': ALERTS_CACHE_CONTROL,
          },
        })
      );
    } catch {
      // Ignore cache write errors cleanly
    }
  }

  return payload;
}
