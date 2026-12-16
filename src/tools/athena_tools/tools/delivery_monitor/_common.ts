/**
 * Shared helpers for the delivery_monitor_* tools.
 *
 * Data contract: the Iceberg tables in athena_ddl/delivery_monitor_state/ (Glue database
 * delivery_monitor_iceberg, see _state.ts), shared with the etl/delivery_monitor worker of the
 * clickhouse_etl repo. Every region belongs to one Amazon marketplace (_markets.ts) and captures only
 * the ASINs a company tracks in that marketplace. Tables are append-only and versioned: writes append
 * a newer version, reads take the latest version per business key. System defaults live under
 * company_id = 0 (regions, thresholds, settings) and company rows override them.
 */
import { z } from 'zod';
import { neonPanelRequest } from '../../../../clients/neonpanel-api';
import type { ToolExecutionContext } from '../../../types';
import { US_MARKETPLACE_ID, marketFor, resolveMarket, supportedMarketsText } from './_markets';
import { dmCurrent, dmLiteral, insertRows, selectRows, type DmTable } from './_state';

/** Request-scoped version stamp (ISO-8601 UTC): every row one tool call writes carries the same version. */
export function nowVersion(): string {
  return new Date().toISOString();
}

/** Athena (Trino) string literal: quotes doubled; a backslash is not an escape character in Trino. */
export function sqlStringLiteral(value: string): string {
  return dmLiteral(value, 'varchar');
}

/**
 * DataForSEO Amazon sellers price per task (pricing page, 2026-12). The charge actually
 * recorded is the `cost` DataForSEO returns for each task.
 *   standard: task_post priority 1, up to ~45 min
 *   priority: task_post priority 2, up to ~1 min
 *   live:     one synchronous request per task, up to ~1 min (ad-hoc checks only)
 */
export const SPEED_COST_USD = { standard: 0.0015, priority: 0.003, live: 0.0033 } as const;
export type Speed = keyof typeof SPEED_COST_USD;
export const SCHEDULE_SPEEDS = ['standard', 'priority'] as const;
export type ScheduleSpeed = (typeof SCHEDULE_SPEEDS)[number];
export const TASK_COST_USD = SPEED_COST_USD.standard;
export const DEFAULT_MAX_TRACKED_ASINS = 1000;
export const DAYS_PER_MONTH = 30.4;

export const TIERS = [
  'SAME_DAY',
  'ONE_DAY',
  'TWO_DAY',
  'STANDARD',
  'SLOW',
  'BACKORDER',
  'NO_BUYBOX',
  'OUT_OF_STOCK',
  'UNKNOWN',
] as const;
export type Tier = (typeof TIERS)[number];
export const SIGNALS = ['green', 'yellow', 'red', 'grey'] as const;
export const PATTERNS = ['NATIONWIDE_FAST', 'REGIONAL_GAP', 'NATIONWIDE_SLOW', 'STOCKOUT', 'MIXED'] as const;
export const TRENDS = ['improving', 'stable', 'degrading', 'new'] as const;
export const CUTOFF_KEYS = ['one_day_max_days', 'two_day_max_days', 'standard_max_days'] as const;

export const ASIN_PATTERN = /^(B0[A-Z0-9]{8}|\d{9}[\dX])$/;
export const asinSchema = z
  .string()
  .transform((s) => s.trim().toUpperCase())
  .refine((s) => ASIN_PATTERN.test(s), { message: 'ASIN must match ^B0[A-Z0-9]{8}$ or be an ISBN-10.' });
export const regionCodeSchema = z
  .string()
  .transform((s) => s.trim().toUpperCase())
  .refine((s) => /^[A-Z][A-Z0-9_]{1,19}$/.test(s), { message: 'region_code must be 2-20 chars: A-Z, 0-9, _.' });
export const isoDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD.');
/** Country code (US, UK/GB, DE, JP, ...), Amazon marketplace id or domain -> marketplace id. */
export const marketplaceSchema = z
  .string()
  .min(2)
  .max(40)
  .transform((v, ctx) => {
    const m = resolveMarket(v);
    if (!m) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Unsupported marketplace '${v}'. Supported: ${supportedMarketsText()}.` });
      return z.NEVER;
    }
    return m.marketplace_id;
  });

/** Adds marketplace (country code) next to marketplace_id on result rows. */
export function withMarketplaceLabel<T extends Record<string, unknown>>(rows: T[]): T[] {
  for (const r of rows) {
    if (r.marketplace_id !== undefined) (r as Record<string, unknown>).marketplace = marketFor(String(r.marketplace_id))?.country ?? r.marketplace_id;
  }
  return rows;
}

/** Writes need marketing or inventory access; same groups gate reads. */
const PERMISSIONS = [
  'view:quicksight_group.inventory_management_new',
  'view:quicksight_group.sales_and_marketing_new',
  'view:quicksight_group.marketing',
];

type CompaniesWithPermissionResponse = {
  companies?: Array<{ company_id?: number; companyId?: number; id?: number }>;
};

export async function permittedCompanyIds(context: ToolExecutionContext): Promise<Set<number>> {
  const ids = new Set<number>();
  for (const permission of PERMISSIONS) {
    try {
      const resp = await neonPanelRequest<CompaniesWithPermissionResponse>({
        token: context.userToken,
        path: `/api/v1/permissions/${encodeURIComponent(permission)}/companies`,
      });
      for (const c of resp.companies ?? []) {
        const id = c?.company_id ?? c?.companyId ?? c?.id;
        if (typeof id === 'number' && Number.isSafeInteger(id) && id > 0) ids.add(id);
      }
    } catch {
      // A token may not hold every group; another group can still authorize.
    }
  }
  return ids;
}

export async function allowedCompanyIds(requested: number[], context: ToolExecutionContext): Promise<number[]> {
  const permitted = await permittedCompanyIds(context);
  return Array.from(new Set(requested)).filter((id) => permitted.has(id));
}

export function notAuthorized(extra: Record<string, unknown> = {}) {
  return { ...extra, error: 'Not authorized for the requested company_ids.' };
}

// --- SQL helpers ----------------------------------------------------------------------------

export function companyIdsSql(ids: readonly number[]): string {
  const safe = ids.filter((n) => Number.isSafeInteger(n) && n >= 0);
  if (safe.length === 0) throw new Error('companyIdsSql needs at least one company id.');
  return safe.join(', ');
}

/** The no-op filter inList and friends return; callers drop it when assembling a WHERE. */
export const NO_FILTER = 'TRUE';

/** `column IN ('a','b')`, or NO_FILTER when there is nothing to filter on. */
export function inList(column: string, values: readonly (string | number)[] | undefined): string {
  if (!values || values.length === 0) return NO_FILTER;
  const rendered = values.map((v) => (typeof v === 'number' ? String(v) : sqlStringLiteral(v)));
  return `${column} IN (${rendered.join(', ')})`;
}

export function dateLiteral(value: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error('Dates must use YYYY-MM-DD.');
  return `DATE '${value}'`;
}

/** `ARRAY[...]` of string literals, for arrays_overlap / contains. */
export function stringArraySql(values: readonly string[]): string {
  return `ARRAY[${values.map(sqlStringLiteral).join(', ')}]`;
}

/** Today's date in the Athena session time zone, UTC (as before the move to Athena). */
export const TODAY_SQL = 'current_date';

/** `current_date - INTERVAL 'n' DAY`. */
export function daysAgoSql(days: number): string {
  if (!Number.isSafeInteger(days) || days < 0) throw new Error('daysAgoSql needs a non-negative integer.');
  return `${TODAY_SQL} - INTERVAL '${days}' DAY`;
}

export async function query(sql: string): Promise<Array<Record<string, unknown>>> {
  return selectRows(sql);
}

export async function insert(table: DmTable, rows: Array<Record<string, unknown>>): Promise<void> {
  await insertRows(table, rows);
}

export function num(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

// --- regions ---------------------------------------------------------------------------------

export type RegionRow = {
  company_id: number;
  region_code: string;
  /** Amazon marketplace id; rows written before 0112 are US. */
  marketplace_id: string;
  /** Postal code (ZIP in the US); a label only when location_coordinate is set. */
  zip: string;
  location_code: number;
  /** 'lat,lng,radius'; tasks are posted by coordinate when set and location_code is 0. */
  location_coordinate: string;
  /** '' = the marketplace default language. */
  language_code: string;
  timezone: string;
  capture_time: string;
  is_active: number;
  speed: ScheduleSpeed;
};

export const REGION_COLUMNS = [
  'company_id', 'region_code', 'marketplace_id', 'zip', 'location_code', 'location_coordinate', 'language_code',
  'timezone', 'capture_time', 'is_active', 'speed', 'updated_at', 'updated_by', 'reason', 'version',
];

export async function loadRegionRows(companyIds: readonly number[]): Promise<RegionRow[]> {
  const rows = await query(
    `SELECT company_id, region_code, marketplace_id, zip, location_code, location_coordinate, language_code,\n` +
      `  timezone, capture_time, is_active, speed\n` +
      `FROM ${dmCurrent('dm_regions')}\nWHERE company_id IN (0, ${companyIdsSql(companyIds)})`,
  );
  return rows.map((r) => ({
    company_id: Number(r.company_id),
    region_code: String(r.region_code),
    marketplace_id: String(r.marketplace_id || US_MARKETPLACE_ID),
    zip: String(r.zip),
    location_code: Number(r.location_code ?? 0),
    location_coordinate: String(r.location_coordinate ?? ''),
    language_code: String(r.language_code ?? ''),
    timezone: String(r.timezone),
    capture_time: String(r.capture_time),
    is_active: Number(r.is_active ?? 1),
    speed: r.speed === 'priority' ? 'priority' : 'standard',
  }));
}

/** What a region posts to DataForSEO: site, language and location. */
export function regionTarget(r: Pick<RegionRow, 'marketplace_id' | 'language_code' | 'location_code' | 'location_coordinate'>) {
  const market = marketFor(r.marketplace_id);
  return {
    marketplace: market?.country ?? r.marketplace_id,
    se_domain: market?.se_domain ?? '',
    language_code: r.language_code || market?.language_code || 'en_US',
    location:
      r.location_code > 0
        ? { location_code: r.location_code }
        : r.location_coordinate
          ? { location_coordinate: r.location_coordinate }
          : null,
  };
}

export function inMarketplace<T extends Pick<RegionRow, 'marketplace_id'>>(regions: readonly T[], marketplaceId: string): T[] {
  const id = marketplaceId || US_MARKETPLACE_ID;
  return regions.filter((r) => (r.marketplace_id || US_MARKETPLACE_ID) === id);
}

/** Defaults overlaid by the company's own rows, keyed by region_code. Includes inactive rows. */
export function effectiveRegions(rows: readonly RegionRow[], companyId: number) {
  const byCode = new Map<string, RegionRow & { source: 'default' | 'company' }>();
  for (const scope of [0, companyId]) {
    for (const r of rows) {
      if (r.company_id === scope) byCode.set(r.region_code, { ...r, source: scope === 0 ? 'default' : 'company' });
    }
  }
  return Array.from(byCode.values()).sort((a, b) => a.region_code.localeCompare(b.region_code));
}

export function activeRegions(rows: readonly RegionRow[], companyId: number) {
  return effectiveRegions(rows, companyId).filter((r) => r.is_active === 1);
}

/** Local date (YYYY-MM-DD) and minutes-past-midnight of `now` in an IANA timezone. */
export function localParts(now: Date, timeZone: string): { date: string; minutes: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '00';
  return { date: `${get('year')}-${get('month')}-${get('day')}`, minutes: Number(get('hour')) * 60 + Number(get('minute')) };
}

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** First local date a newly tracked ASIN will be captured in a region. */
export function nextCaptureDate(region: Pick<RegionRow, 'timezone' | 'capture_time'>, now: Date): string {
  const { date, minutes } = localParts(now, region.timezone);
  const [hh] = region.capture_time.split(':').map(Number);
  // The hourly worker picks a region up during its capture hour.
  if (minutes < (hh + 1) * 60 - 5) return date;
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

// --- thresholds and settings -------------------------------------------------------------------

export type ThresholdRow = { company_id: number; threshold_key: string; signal: string; value: number };

export async function loadThresholdRows(companyIds: readonly number[]): Promise<ThresholdRow[]> {
  const rows = await query(
    `SELECT company_id, threshold_key, signal, value\nFROM ${dmCurrent('dm_thresholds')}\n` +
      `WHERE company_id IN (0, ${companyIdsSql(companyIds)})`,
  );
  return rows.map((r) => ({
    company_id: Number(r.company_id),
    threshold_key: String(r.threshold_key),
    signal: String(r.signal ?? ''),
    value: Number(r.value ?? 0),
  }));
}

export function effectiveThresholds(rows: readonly ThresholdRow[], companyId: number) {
  const byKey = new Map<string, ThresholdRow & { source: 'default' | 'company' }>();
  for (const scope of [0, companyId]) {
    for (const r of rows) {
      if (r.company_id === scope) byKey.set(r.threshold_key, { ...r, source: scope === 0 ? 'default' : 'company' });
    }
  }
  return Array.from(byKey.values()).sort((a, b) => a.threshold_key.localeCompare(b.threshold_key));
}

export type CompanySettings = { max_tracked_asins: number };

export async function loadSettings(companyId: number): Promise<CompanySettings> {
  const rows = await query(
    `SELECT company_id, max_tracked_asins\nFROM ${dmCurrent('dm_company_settings')}\n` +
      `WHERE company_id IN (0, ${companyIdsSql([companyId])})\nORDER BY company_id`,
  );
  let max = DEFAULT_MAX_TRACKED_ASINS;
  for (const r of rows) {
    max = Number(r.max_tracked_asins ?? DEFAULT_MAX_TRACKED_ASINS) || DEFAULT_MAX_TRACKED_ASINS;
  }
  return { max_tracked_asins: max };
}

/** Scheduled cost per month: every active ASIN once a day in every active region, at that region's speed. */
export function projectedMonthlyCost(activeAsins: number, regions: ReadonlyArray<{ speed?: string }>): number {
  const perDay = regions.reduce((sum, r) => sum + (r.speed === 'priority' ? SPEED_COST_USD.priority : SPEED_COST_USD.standard), 0);
  return Math.round(activeAsins * perDay * DAYS_PER_MONTH * 100) / 100;
}

/** Same, per marketplace: ASINs tracked in a marketplace are captured only in that marketplace's regions. */
export function projectedMonthlyCostByMarket(
  activeByMarketplace: ReadonlyMap<string, number>,
  regions: ReadonlyArray<{ speed?: string; marketplace_id?: string }>,
): number {
  let total = 0;
  for (const [marketplaceId, count] of activeByMarketplace) {
    total += projectedMonthlyCost(count, inMarketplace(regions.map((r) => ({ ...r, marketplace_id: r.marketplace_id ?? '' })), marketplaceId));
  }
  return Math.round(total * 100) / 100;
}

/** Month-to-date spend: scheduled share in dm_daily_signals plus ad-hoc checks. */
export function buildMonthToDateSpendSql(companyIds: readonly number[]): string {
  const ids = companyIdsSql(companyIds);
  const monthStart = `date_trunc('month', ${TODAY_SQL})`;
  return (
    `SELECT company_id, sum(cost) AS spend FROM (\n` +
    `  SELECT company_id, cost_usd AS cost FROM ${dmCurrent('dm_daily_signals')}\n` +
    `  WHERE company_id IN (${ids}) AND capture_date >= ${monthStart}\n` +
    `  UNION ALL\n` +
    `  SELECT requested_by_company_id AS company_id, cost_usd AS cost FROM ${dmCurrent('dm_snapshots_raw')}\n` +
    `  WHERE is_adhoc = 1 AND requested_by_company_id IN (${ids}) AND capture_date >= ${monthStart}\n` +
    `) AS spend_rows\nGROUP BY company_id`
  );
}

export async function monthToDateSpend(companyIds: readonly number[]): Promise<Map<number, number>> {
  const rows = await query(buildMonthToDateSpendSql(companyIds));
  return new Map(rows.map((r) => [Number(r.company_id), Number(r.spend ?? 0)]));
}

/** Marketplace ids each company tracks active ASINs in. */
export async function trackedMarketplaces(companyIds: readonly number[]): Promise<Map<number, Set<string>>> {
  const rows = await query(
    `SELECT DISTINCT company_id, marketplace_id FROM ${dmCurrent('dm_tracked_asins')}\n` +
      `WHERE company_id IN (${companyIdsSql(companyIds)})`,
  );
  const out = new Map<number, Set<string>>(companyIds.map((id) => [id, new Set<string>()]));
  for (const r of rows) out.get(Number(r.company_id))?.add(String(r.marketplace_id || US_MARKETPLACE_ID));
  return out;
}

/** Active regions a company actually captures: those of marketplaces where it tracks ASINs. */
export function regionsInUse(rows: readonly RegionRow[], companyId: number, marketplaces: ReadonlySet<string>) {
  return activeRegions(rows, companyId).filter((r) => marketplaces.has(r.marketplace_id || US_MARKETPLACE_ID));
}

/** Active tracked ASINs per marketplace id. */
export async function activeTrackedCounts(companyId: number): Promise<Map<string, number>> {
  const rows = await query(
    `SELECT marketplace_id, count(*) AS n FROM ${dmCurrent('dm_tracked_asins')}\n` +
      `WHERE company_id = ${companyIdsSql([companyId])} GROUP BY marketplace_id`,
  );
  return new Map(rows.map((r) => [String(r.marketplace_id || US_MARKETPLACE_ID), Number(r.n ?? 0)]));
}

/** Marketplace country codes resolve through lh_marts.ba_marketplaces (shared with Brand Analytics). */
export const MARKETPLACE_COUNTRY_JOIN =
  `LEFT JOIN (SELECT marketplace_id, arbitrary(country_code) AS country_code FROM lh_marts.ba_marketplaces GROUP BY marketplace_id) AS mk\n` +
  `  ON mk.marketplace_id = t.marketplace_id`;

/**
 * One title per (company, marketplace, asin) from lh_marts.ba_asin_attributes (shared with Brand
 * Analytics), as a LEFT JOIN aliased `alias` with columns <alias>_company_id, <alias>_marketplace_id,
 * <alias>_asin and title. company_id NULL rows count as company 0.
 */
export function titleJoinSql(ids: string, base: string, alias = 'ti'): string {
  return (
    `LEFT JOIN (\n` +
    `  SELECT coalesce(a.company_id, 0) AS ${alias}_company_id, a.marketplace_id AS ${alias}_marketplace_id, a.asin AS ${alias}_asin,\n` +
    `    arbitrary(a.title) AS title\n` +
    `  FROM lh_marts.ba_asin_attributes AS a\n` +
    `  WHERE coalesce(a.company_id, 0) IN (${ids})\n` +
    `  GROUP BY coalesce(a.company_id, 0), a.marketplace_id, a.asin\n` +
    `) AS ${alias} ON ${alias}.${alias}_company_id = ${base}.company_id AND ${alias}.${alias}_marketplace_id = ${base}.marketplace_id` +
    ` AND ${alias}.${alias}_asin = ${base}.asin`
  );
}
