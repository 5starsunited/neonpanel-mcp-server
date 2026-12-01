/**
 * Shared helpers for the delivery_monitor_* tools.
 *
 * Data contract: clickhouse_etl migration 0109_delivery_monitor and the
 * etl/delivery_monitor worker. State tables are SharedReplacingMergeTree(version):
 * writes append a newer version, reads use FINAL. System defaults live under
 * company_id = 0 (regions, thresholds, settings) and company rows override them.
 */
import { z } from 'zod';
import { insertClickHouseJsonEachRow, runClickHouseQuery } from '../../../../clients/clickhouse';
import { neonPanelRequest } from '../../../../clients/neonpanel-api';
import { logger } from '../../../../logging/logger';
import type { ToolExecutionContext } from '../../../types';
import { nowVersion, sqlStringLiteral } from '../brand_analytics/_clickhouse';

export { nowVersion, sqlStringLiteral };

export const TASK_COST_USD = 0.0015;
export const BUDGET_HEADROOM = 1.2;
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

/** `column IN ('a','b')`, or `1` when there is nothing to filter on. */
export function inList(column: string, values: readonly (string | number)[] | undefined): string {
  if (!values || values.length === 0) return '1';
  const rendered = values.map((v) => (typeof v === 'number' ? String(v) : sqlStringLiteral(v)));
  return `${column} IN (${rendered.join(', ')})`;
}

export function dateLiteral(value: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error('Dates must use YYYY-MM-DD.');
  return `toDate(${sqlStringLiteral(value)})`;
}

export async function query(sql: string): Promise<Array<Record<string, unknown>>> {
  const result = await runClickHouseQuery({ query: sql });
  logger.info(
    { deliveryMonitor: { rows: result.rows.length, elapsedSec: result.stats?.elapsedSec } },
    'Delivery monitor ClickHouse query completed',
  );
  return result.rows ?? [];
}

export async function insert(table: string, columns: string[], rows: Array<Record<string, unknown>>): Promise<void> {
  if (rows.length === 0) return;
  await insertClickHouseJsonEachRow({ table, columns, rows });
  logger.info({ deliveryMonitor: { table, insertedRows: rows.length } }, 'Delivery monitor state insert completed');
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
  zip: string;
  location_code: number;
  timezone: string;
  capture_time: string;
  is_active: number;
};

export const REGION_COLUMNS = [
  'company_id', 'region_code', 'zip', 'location_code', 'timezone', 'capture_time', 'is_active',
  'updated_at', 'updated_by', 'reason', 'version',
];

export async function loadRegionRows(companyIds: readonly number[]): Promise<RegionRow[]> {
  const rows = await query(
    `SELECT company_id, region_code, zip, location_code, timezone, capture_time, is_active\n` +
      `FROM analytics.dm_regions FINAL\nWHERE company_id IN (0, ${companyIdsSql(companyIds)})`,
  );
  return rows.map((r) => ({
    company_id: Number(r.company_id),
    region_code: String(r.region_code),
    zip: String(r.zip),
    location_code: Number(r.location_code ?? 0),
    timezone: String(r.timezone),
    capture_time: String(r.capture_time),
    is_active: Number(r.is_active ?? 1),
  }));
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
    `SELECT company_id, threshold_key, signal, value\nFROM analytics.dm_thresholds FINAL\n` +
      `WHERE is_active = 1 AND company_id IN (0, ${companyIdsSql(companyIds)})`,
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

export type CompanySettings = { max_tracked_asins: number; monthly_budget_usd: number | null; budget_source: 'company' | 'derived' };

export async function loadSettings(companyId: number): Promise<CompanySettings> {
  const rows = await query(
    `SELECT company_id, max_tracked_asins, monthly_budget_usd\nFROM analytics.dm_company_settings FINAL\n` +
      `WHERE is_active = 1 AND company_id IN (0, ${companyIdsSql([companyId])})\nORDER BY company_id`,
  );
  let max = DEFAULT_MAX_TRACKED_ASINS;
  let budget: number | null = null;
  for (const r of rows) {
    max = Number(r.max_tracked_asins ?? DEFAULT_MAX_TRACKED_ASINS) || DEFAULT_MAX_TRACKED_ASINS;
    budget = num(r.monthly_budget_usd);
  }
  return { max_tracked_asins: max, monthly_budget_usd: budget, budget_source: budget === null ? 'derived' : 'company' };
}

export function derivedMonthlyBudget(activeAsins: number, regionCount: number): number {
  return activeAsins * Math.max(regionCount, 1) * 31 * TASK_COST_USD * BUDGET_HEADROOM;
}

export function projectedMonthlyCost(activeAsins: number, regionCount: number): number {
  return Math.round(activeAsins * regionCount * DAYS_PER_MONTH * TASK_COST_USD * 100) / 100;
}

/** Month-to-date spend: scheduled share in dm_daily_signals plus ad-hoc checks. */
export async function monthToDateSpend(companyIds: readonly number[]): Promise<Map<number, number>> {
  const ids = companyIdsSql(companyIds);
  const rows = await query(
    `SELECT company_id, sum(cost) AS spend FROM (\n` +
      `  SELECT company_id, cost_usd AS cost FROM analytics.dm_daily_signals FINAL\n` +
      `  WHERE company_id IN (${ids}) AND capture_date >= toStartOfMonth(today())\n` +
      `  UNION ALL\n` +
      `  SELECT requested_by_company_id AS company_id, cost_usd AS cost FROM analytics.dm_snapshots_raw FINAL\n` +
      `  WHERE is_adhoc = 1 AND requested_by_company_id IN (${ids}) AND capture_date >= toStartOfMonth(today())\n` +
      `) GROUP BY company_id`,
  );
  return new Map(rows.map((r) => [Number(r.company_id), Number(r.spend ?? 0)]));
}

export async function activeTrackedCount(companyId: number): Promise<number> {
  const rows = await query(
    `SELECT count() AS n FROM analytics.dm_tracked_asins FINAL WHERE company_id = ${companyIdsSql([companyId])} AND is_active = 1`,
  );
  return Number(rows[0]?.n ?? 0);
}

/** Marketplace country codes resolve through etl.ba_marketplaces (shared with Brand Analytics). */
export const MARKETPLACE_COUNTRY_JOIN =
  `LEFT JOIN (SELECT marketplace_id, any(country_code) AS country_code FROM etl.ba_marketplaces GROUP BY marketplace_id) AS mk\n` +
  `  ON mk.marketplace_id = t.marketplace_id`;
