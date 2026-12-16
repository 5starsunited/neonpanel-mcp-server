import { z } from 'zod';
import type { ToolRegistry } from '../../../../types';
import {
  allowedCompanyIds,
  companyIdsSql,
  dateLiteral,
  daysAgoSql,
  inList,
  isoDateSchema,
  loadRegionRows,
  marketplaceSchema,
  notAuthorized,
  query,
  regionsInUse,
  titleJoinSql,
  trackedMarketplaces,
} from '../_common';
import { dmCurrent, dmRollup, dmTable } from '../_state';
import { marketFor } from '../_markets';

const LIST_CAP = 50;

export const inputSchema = z
  .object({
    company_ids: z.array(z.coerce.number().int().min(1)).min(1),
    as_of: isoDateSchema.optional().describe('Capture date to report on. Default: the latest capture date per company and marketplace.'),
    marketplace: z
      .array(marketplaceSchema)
      .optional()
      .describe('Country codes (US, UK, DE, JP, ...) or marketplace ids. Default: every marketplace the company tracks.'),
    since: isoDateSchema.optional().describe('Compare against the state on this date. Default: the capture date before as_of.'),
    min_severity: z.number().int().min(0).max(100).default(0).optional(),
    only_changes: z.boolean().default(true).optional().describe('false also lists every red region, not only new / recovered / persistent.'),
  })
  .strict();

/**
 * One row per (company, marketplace, asin, region) with its state at as_of and at since.
 * as_of defaults to the latest capture date per company and marketplace (marketplaces sit in
 * different time zones: Tokyo captures tomorrow's date while the US is still on today).
 * `since` defaults to the latest capture date before as_of, per company/asin/region.
 */
export function buildDigestSql(companyIds: number[], asOf?: string, since?: string, marketplaceIds?: string[]): string {
  const ids = companyIdsSql(companyIds);
  const mk = inList('marketplace_id', marketplaceIds);
  const asOfSql = asOf
    ? `SELECT company_id, marketplace_id, ${dateLiteral(asOf)} AS d FROM ${dmTable('dm_daily_signals')} WHERE company_id IN (${ids}) AND ${mk} GROUP BY company_id, marketplace_id`
    : `SELECT company_id, marketplace_id, max(capture_date) AS d FROM ${dmTable('dm_daily_signals')} WHERE company_id IN (${ids}) AND ${mk} AND capture_date >= ${daysAgoSql(14)} GROUP BY company_id, marketplace_id`;
  const thenCond = since ? `capture_date <= ${dateLiteral(since)}` : 'capture_date < as_of_d';
  const now = 'capture_date = as_of_d';
  // A region with no capture in a window yields '' / 0 rather than NULL (the earlier contract), so e.g.
  // a first-ever red still compares signal_then ('') != 'red'.
  return `-- delivery_monitor_get_daily_digest
WITH
as_of AS (${asOfSql}),
hist AS (
  SELECT s.*, a.d AS as_of_d
  FROM ${dmCurrent('dm_daily_signals')} AS s
  INNER JOIN as_of AS a ON a.company_id = s.company_id AND a.marketplace_id = s.marketplace_id
  WHERE s.company_id IN (${ids}) AND s.capture_date <= a.d AND s.capture_date >= a.d - INTERVAL '30' DAY
),
state AS (
  SELECT
    company_id, marketplace_id, asin, region_code,
    arbitrary(as_of_d) AS as_of_date,
    coalesce(max_by(signal, capture_date) FILTER (WHERE ${now}), '') AS signal_now,
    coalesce(max_by(tier, capture_date) FILTER (WHERE ${now}), '') AS tier_now,
    coalesce(max_by(delivery_message, capture_date) FILTER (WHERE ${now}), '') AS message_now,
    coalesce(max_by(days_in_current_signal, capture_date) FILTER (WHERE ${now}), 0) AS days_in_signal,
    coalesce(max_by(check_url, capture_date) FILTER (WHERE ${now}), '') AS check_url,
    count_if(${now}) > 0 AS captured_now,
    max(capture_date) FILTER (WHERE ${thenCond}) AS then_date,
    coalesce(max_by(signal, capture_date) FILTER (WHERE ${thenCond}), '') AS signal_then,
    coalesce(max_by(tier, capture_date) FILTER (WHERE ${thenCond}), '') AS tier_then,
    arbitrary(brand) AS brand,
    arbitrary(priority) AS priority
  FROM hist
  GROUP BY company_id, marketplace_id, asin, region_code
)
SELECT
  st.company_id AS company_id,
  st.marketplace_id AS marketplace_id,
  st.asin AS asin,
  st.region_code AS region_code,
  st.as_of_date AS as_of_date,
  st.signal_now AS signal_now,
  st.tier_now AS tier_now,
  st.message_now AS message_now,
  st.days_in_signal AS days_in_signal,
  st.check_url AS check_url,
  st.captured_now AS captured_now,
  st.then_date AS then_date,
  st.signal_then AS signal_then,
  st.tier_then AS tier_then,
  st.brand AS brand,
  st.priority AS priority,
  r.severity_score AS severity_score,
  r.pattern AS pattern,
  ti.title AS title,
  CASE
    WHEN NOT st.captured_now THEN 'not_captured'
    WHEN st.signal_now = 'red' AND st.signal_then != 'red' THEN 'new_red'
    WHEN st.signal_then = 'red' AND st.signal_now IN ('yellow', 'green') THEN 'recovered'
    WHEN st.signal_now = 'red' AND st.days_in_signal >= 3 THEN 'persistent_red'
    WHEN st.signal_now = 'red' THEN 'red'
    ELSE 'other'
  END AS digest_bucket
FROM state AS st
LEFT JOIN (
  SELECT company_id, marketplace_id, asin, capture_date, severity_score, pattern
  FROM ${dmRollup()}
  WHERE company_id IN (${ids})
) AS r
  ON r.company_id = st.company_id AND r.marketplace_id = st.marketplace_id AND r.asin = st.asin AND r.capture_date = st.as_of_date
${titleJoinSql(ids, 'st')}`;
}

type Row = Record<string, unknown>;

export function shapeDigest(
  rows: Row[],
  options: { minSeverity: number; onlyChanges: boolean; expectedRegions: Map<number, string[]> },
) {
  const byCompany = new Map<number, Row[]>();
  for (const r of rows) byCompany.set(Number(r.company_id), [...(byCompany.get(Number(r.company_id)) ?? []), r]);

  const entry = (r: Row) => ({
    marketplace: marketFor(String(r.marketplace_id ?? ''))?.country ?? r.marketplace_id ?? null,
    asin: r.asin,
    title: r.title ?? null,
    region_code: r.region_code,
    tier: r.tier_now,
    previous_tier: r.tier_then || null,
    delivery_message: r.message_now,
    days_in_red: r.signal_now === 'red' ? Number(r.days_in_signal) : 0,
    severity_score: r.severity_score === null || r.severity_score === undefined ? null : Number(r.severity_score),
    check_url: r.check_url,
  });
  const sortBySeverity = (a: Row, b: Row) => Number(b.severity_score ?? 0) - Number(a.severity_score ?? 0);
  const bucket = (list: Row[], name: string) => {
    const matching = list
      .filter((r) => r.digest_bucket === name && Number(r.severity_score ?? 0) >= options.minSeverity)
      .sort(sortBySeverity);
    return { total: matching.length, items: matching.slice(0, LIST_CAP).map(entry) };
  };

  return Array.from(byCompany.entries()).map(([companyId, list]) => {
    const captured = list.filter((r) => r.captured_now === true || Number(r.captured_now) === 1);
    const asOfByMarket: Record<string, string> = {};
    for (const r of list) {
      const label = String(marketFor(String(r.marketplace_id ?? ''))?.country ?? r.marketplace_id ?? '');
      asOfByMarket[label] = String(r.as_of_date ?? '');
    }
    const asOf = Object.values(asOfByMarket).sort().pop() ?? '';
    const capturedRegions = new Set(captured.map((r) => String(r.region_code)));
    const missingRegions = (options.expectedRegions.get(companyId) ?? []).filter((c) => !capturedRegions.has(c));
    const counts = { red: 0, yellow: 0, green: 0, grey: 0 } as Record<string, number>;
    for (const r of captured) counts[String(r.signal_now)] = (counts[String(r.signal_now)] ?? 0) + 1;
    const countsThen = { red: 0, yellow: 0, green: 0, grey: 0 } as Record<string, number>;
    for (const r of list) if (r.signal_then) countsThen[String(r.signal_then)] = (countsThen[String(r.signal_then)] ?? 0) + 1;
    const unknown = captured.filter((r) => r.tier_now === 'UNKNOWN').length;
    return {
      company_id: companyId,
      as_of: asOf,
      as_of_by_marketplace: asOfByMarket,
      data_complete: missingRegions.length === 0,
      headline: {
        region_rows: captured.length,
        counts_by_signal: counts,
        change_vs_previous: Object.fromEntries(Object.keys(counts).map((k) => [k, counts[k] - (countsThen[k] ?? 0)])),
      },
      new_red: bucket(list, 'new_red'),
      persistent_red: bucket(list, 'persistent_red'),
      recovered: bucket(list, 'recovered'),
      ...(options.onlyChanges ? {} : { other_red: bucket(list, 'red') }),
      data_quality: {
        regions_not_captured: missingRegions,
        unknown_captures: unknown,
        note:
          missingRegions.length > 0
            ? `Regions not yet captured on their latest date: ${missingRegions.join(', ')}. Signals are ready ~90 minutes after each region's local capture time.`
            : unknown > 0
              ? `${unknown} capture(s) failed (UNKNOWN, grey) and are excluded from red.`
              : null,
      },
    };
  });
}

export function registerDeliveryMonitorGetDailyDigestTool(registry: ToolRegistry) {
  registry.register({
    name: 'delivery_monitor_get_daily_digest',
    description:
      'What changed in the Amazon Delivery Monitor, ready to post as a notification (built for Claude scheduled tasks). ' +
      'Per company: headline counts by signal and change vs the previous capture, then three lists — new_red (turned red), persistent_red (red 3+ days) and recovered (red -> yellow/green) — ' +
      'each with ASIN, title, region, tier, delivery message and severity (capped at 50 items, with totals). ' +
      'Covers every Amazon marketplace the company tracks; each item names its marketplace, and as_of_by_marketplace gives each marketplace\'s latest capture date (regions capture at 10:00 local). ' +
      'data_complete=false and data_quality.regions_not_captured say which regions are still missing when a digest runs early. ' +
      'Typical schedule: one digest per marketplace group, e.g. marketplace=[US] daily 15:00 US Eastern, marketplace=[UK,DE,FR,IT,ES] daily 12:00 UTC, marketplace=[JP,AU] daily 03:00 UTC.',
    isConsequential: false,
    inputSchema,
    outputSchema: { type: 'object', additionalProperties: true },
    execute: async (args, context) => {
      const parsed = inputSchema.parse(args);
      const companyIds = await allowedCompanyIds(parsed.company_ids, context);
      if (companyIds.length === 0) return notAuthorized({ companies: [] });
      const [rows, regionRows, tracked] = await Promise.all([
        query(buildDigestSql(companyIds, parsed.as_of, parsed.since, parsed.marketplace)),
        loadRegionRows(companyIds),
        trackedMarketplaces(companyIds),
      ]);
      const expected = new Map(
        companyIds.map((id) => {
          const markets = new Set(
            Array.from(tracked.get(id) ?? []).filter((m) => !parsed.marketplace?.length || parsed.marketplace.includes(m)),
          );
          return [id, regionsInUse(regionRows, id, markets).map((r) => r.region_code)];
        }),
      );
      const companies = shapeDigest(rows, {
        minSeverity: parsed.min_severity ?? 0,
        onlyChanges: parsed.only_changes !== false,
        expectedRegions: expected,
      });
      return {
        companies,
        data_complete: companies.every((c) => c.data_complete),
        ...(companies.length === 0 ? { message: 'No captures yet for these companies.' } : {}),
      };
    },
  });
}
