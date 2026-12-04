import { z } from 'zod';
import type { ToolRegistry } from '../../../../types';
import {
  PATTERNS,
  SIGNALS,
  TIERS,
  TRENDS,
  allowedCompanyIds,
  asinSchema,
  companyIdsSql,
  dateLiteral,
  inList,
  isoDateSchema,
  marketplaceSchema,
  notAuthorized,
  query,
  regionCodeSchema,
  sqlStringLiteral,
  withMarketplaceLabel,
} from '../_common';

export const inputSchema = z
  .object({
    company_ids: z.array(z.coerce.number().int().min(1)).min(1),
    view: z.enum(['asin', 'region']).default('asin').optional()
      .describe("asin (default): one rollup row per ASIN with a regions[] breakdown. region: one row per ASIN x region."),
    date: isoDateSchema.optional().describe('Region-local capture date. Default: latest complete capture date per company and marketplace.'),
    date_from: isoDateSchema.optional(),
    date_to: isoDateSchema.optional(),
    signal: z.array(z.enum(SIGNALS)).optional().describe('region view: the region signal. asin view: overall_signal (worst region).'),
    tier: z.array(z.enum(TIERS)).optional(),
    marketplace: z.array(marketplaceSchema).optional().describe('Country codes (US, UK, DE, JP, ...) or marketplace ids. Default: every marketplace.'),
    region_code: z.array(regionCodeSchema).optional(),
    pattern: z.array(z.enum(PATTERNS)).optional(),
    signal_changed: z.boolean().optional().describe('Only rows whose signal changed since the previous capture.'),
    trend: z.array(z.enum(TRENDS)).optional(),
    min_days_in_signal: z.number().int().min(1).max(365).optional(),
    is_expected_seller: z.boolean().optional().describe('false = we do not hold the buy box.'),
    asin: z.array(asinSchema).max(1000).optional(),
    brand: z.array(z.string().min(1).max(200)).optional(),
    parent_asin: z.array(z.string().min(1).max(20)).optional(),
    product_family: z.array(z.string().min(1).max(200)).optional(),
    tags: z.array(z.string().min(1).max(100)).optional(),
    priority: z.array(z.number().int().min(1).max(5)).optional(),
    min_severity: z.number().int().min(0).max(100).optional(),
    sort: z.enum(['severity_score', 'days_in_current_signal', 'tier_rank', 'asin']).default('severity_score').optional(),
    limit: z.coerce.number().int().min(1).max(1000).default(100).optional(),
  })
  .strict()
  .refine((v) => !(v.date && (v.date_from || v.date_to)), { message: 'Use either date or date_from/date_to.' });

export type ListSignalsInput = z.infer<typeof inputSchema>;

function dateFilterSql(p: ListSignalsInput, alias: string): string {
  if (p.date) return `${alias}.capture_date = ${dateLiteral(p.date)}`;
  if (p.date_from || p.date_to) {
    return [
      p.date_from ? `${alias}.capture_date >= ${dateLiteral(p.date_from)}` : '1',
      p.date_to ? `${alias}.capture_date <= ${dateLiteral(p.date_to)}` : '1',
    ].join(' AND ');
  }
  return `(${alias}.company_id, ${alias}.marketplace_id, ${alias}.capture_date) IN (SELECT company_id, marketplace_id, d FROM latest_date)`;
}

/**
 * Latest capture date per company and marketplace on which every region seen in the last 7 days
 * was captured. Per marketplace because marketplaces sit in different time zones.
 */
function latestDateCte(ids: string): string {
  return `latest_date AS (
  SELECT company_id, marketplace_id, maxIf(capture_date, n >= full_n) AS d
  FROM (
    SELECT company_id, marketplace_id, capture_date, n,
      max(n) OVER (PARTITION BY company_id, marketplace_id) AS full_n
    FROM (
      SELECT company_id, marketplace_id, capture_date, uniqExact(region_code) AS n
      FROM analytics.dm_daily_signals FINAL
      WHERE company_id IN (${ids}) AND capture_date >= today() - 7
      GROUP BY company_id, marketplace_id, capture_date
    )
  )
  GROUP BY company_id, marketplace_id
)`;
}

function regionFilters(p: ListSignalsInput, alias: string, includeSignal: boolean): string[] {
  const f: string[] = [];
  if (includeSignal) f.push(inList(`${alias}.signal`, p.signal));
  f.push(inList(`${alias}.tier`, p.tier));
  f.push(inList(`${alias}.region_code`, p.region_code));
  f.push(inList(`${alias}.trend`, p.trend));
  if (p.signal_changed !== undefined) f.push(`${alias}.signal_changed = ${p.signal_changed ? 1 : 0}`);
  if (p.min_days_in_signal !== undefined) f.push(`${alias}.days_in_current_signal >= ${p.min_days_in_signal}`);
  if (p.is_expected_seller !== undefined) f.push(`${alias}.is_expected_seller = ${p.is_expected_seller ? 1 : 0}`);
  return f.filter((x) => x !== '1');
}

function attributeFilters(p: ListSignalsInput, alias: string, trackedAlias: string): string[] {
  const f = [
    inList(`${alias}.marketplace_id`, p.marketplace),
    inList(`${alias}.asin`, p.asin),
    inList(`${alias}.brand`, p.brand),
    inList(`${alias}.parent_asin`, p.parent_asin),
    inList(`${alias}.product_family`, p.product_family),
    inList(`${alias}.priority`, p.priority),
  ];
  if (p.tags?.length) f.push(`hasAny(${trackedAlias}.tags, [${p.tags.map(sqlStringLiteral).join(', ')}])`);
  return f.filter((x) => x !== '1');
}

/*
 * Every joined side exposes its own column names (t_asin, ti_asin, d_asin, r_asin, ...).
 * When two sides of a JOIN both carried `asin`, production ClickHouse rejected the query
 * with "JOIN ... ambiguous identifier 'asin'" (Code 207), in both views.
 */
const TRACKED_JOIN = (ids: string, base: string) => `LEFT JOIN (
  SELECT company_id AS t_company_id, marketplace_id AS t_marketplace_id, asin AS t_asin, tags
  FROM analytics.dm_tracked_asins FINAL
  WHERE company_id IN (${ids})
) AS t ON t.t_company_id = ${base}.company_id AND t.t_marketplace_id = ${base}.marketplace_id AND t.t_asin = ${base}.asin`;

const TITLE_JOIN = (ids: string, base: string) => `LEFT JOIN (
  SELECT ifNull(a.company_id, 0) AS ti_company_id, a.marketplace_id AS ti_marketplace_id, a.asin AS ti_asin, any(a.title) AS title
  FROM etl.ba_asin_attributes AS a
  WHERE has([${ids}], ifNull(a.company_id, 0))
  GROUP BY ti_company_id, ti_marketplace_id, ti_asin
) AS ti ON ti.ti_company_id = ${base}.company_id AND ti.ti_marketplace_id = ${base}.marketplace_id AND ti.ti_asin = ${base}.asin`;

/** Returns the filtered row set (no ORDER/LIMIT) and the expression to sort by. */
export function buildListSignalsSql(p: ListSignalsInput, companyIds: number[]): { filtered: string; orderBy: string } {
  const ids = companyIdsSql(companyIds);
  const view = p.view ?? 'asin';
  const sort = p.sort ?? 'severity_score';
  const withLatest = !p.date && !p.date_from && !p.date_to;
  const ctes = [
    withLatest ? latestDateCte(ids) : null,
    `sig AS (
  SELECT * FROM analytics.dm_daily_signals AS sig_src FINAL
  WHERE sig_src.company_id IN (${ids}) AND ${dateFilterSql(p, 'sig_src')}
)`,
    `roll AS (
  SELECT * FROM etl.dm_asin_daily_rollup AS roll_src
  WHERE roll_src.company_id IN (${ids}) AND ${dateFilterSql(p, 'roll_src')}
)`,
  ].filter(Boolean);

  if (view === 'region') {
    const where = [
      ...regionFilters(p, 's', true),
      ...attributeFilters(p, 's', 't'),
      inList('r.pattern', p.pattern),
      p.min_severity !== undefined ? `r.severity_score >= ${p.min_severity}` : '1',
    ].filter((x) => x !== '1');
    const filtered = `WITH ${ctes.join(',\n')}
SELECT
  s.company_id AS company_id, s.capture_date AS capture_date, s.marketplace_id AS marketplace_id, s.asin AS asin, ti.title AS title,
  s.parent_asin AS parent_asin, s.brand AS brand, s.product_family AS product_family, nullIf(s.priority, 0) AS priority,
  s.region_code AS region_code, s.zip AS zip, s.tier AS tier, s.tier_rank AS tier_rank, s.signal AS signal,
  s.days_to_delivery_fastest AS days_to_delivery_fastest, s.days_to_delivery_standard AS days_to_delivery_standard,
  s.delivery_message AS delivery_message, s.delivery_price AS delivery_price,
  s.buybox_seller AS buybox_seller, s.is_expected_seller AS is_expected_seller, s.buybox_price AS buybox_price,
  s.offer_count AS offer_count, s.used_offer_count AS used_offer_count,
  s.prev_signal AS prev_signal, s.prev_tier AS prev_tier, s.signal_changed AS signal_changed, s.trend AS trend,
  s.days_in_current_signal AS days_in_current_signal, s.best_tier_7d AS best_tier_7d, s.worst_tier_7d AS worst_tier_7d,
  r.overall_signal AS overall_signal, r.pattern AS pattern, r.severity_score AS severity_score,
  s.captured_at AS captured_at, s.check_url AS check_url, s.parse_confidence AS parse_confidence
FROM sig AS s
LEFT JOIN (
  SELECT company_id AS r_company_id, marketplace_id AS r_marketplace_id, asin AS r_asin, capture_date AS r_capture_date,
    overall_signal, pattern, severity_score
  FROM roll
) AS r ON r.r_company_id = s.company_id AND r.r_marketplace_id = s.marketplace_id AND r.r_asin = s.asin AND r.r_capture_date = s.capture_date
${TRACKED_JOIN(ids, 's')}
${TITLE_JOIN(ids, 's')}
WHERE ${where.length ? where.join('\n  AND ') : '1'}`;
    const orderBy = {
      severity_score: 'severity_score DESC, tier_rank DESC, asin, region_code',
      days_in_current_signal: 'days_in_current_signal DESC, severity_score DESC, asin, region_code',
      tier_rank: 'tier_rank DESC, severity_score DESC, asin, region_code',
      asin: 'asin, region_code, capture_date',
    }[sort];
    return { filtered, orderBy };
  }

  const regionWhere = regionFilters(p, 'x', false);
  const where = [
    inList('r.overall_signal', p.signal),
    inList('r.pattern', p.pattern),
    p.min_severity !== undefined ? `r.severity_score >= ${p.min_severity}` : '1',
    ...attributeFilters(p, 'r', 't'),
    regionWhere.length
      ? `(r.company_id, r.marketplace_id, r.asin, r.capture_date) IN (SELECT x.company_id, x.marketplace_id, x.asin, x.capture_date FROM sig AS x WHERE ${regionWhere.join(' AND ')})`
      : '1',
  ].filter((x) => x !== '1');
  const filtered = `WITH ${ctes.join(',\n')}
SELECT
  r.company_id AS company_id, r.capture_date AS capture_date, r.marketplace_id AS marketplace_id, r.asin AS asin, ti.title AS title,
  r.parent_asin AS parent_asin, r.brand AS brand, r.product_family AS product_family, nullIf(r.priority, 0) AS priority,
  r.overall_signal AS overall_signal, r.overall_signal AS signal, r.pattern AS pattern, r.severity_score AS severity_score,
  r.worst_tier AS worst_tier, r.worst_tier_rank AS tier_rank,
  r.regions_captured AS regions_captured, r.regions_green AS regions_green, r.regions_yellow AS regions_yellow,
  r.regions_red AS regions_red, r.regions_grey AS regions_grey, r.red_regions AS red_regions,
  r.days_in_red AS days_in_current_signal, r.any_signal_changed AS signal_changed, r.last_captured_at AS captured_at,
  d.regions AS regions
FROM roll AS r
LEFT JOIN (
  SELECT company_id AS d_company_id, marketplace_id AS d_marketplace_id, asin AS d_asin, capture_date AS d_capture_date,
    groupArray(CAST(tuple(region_code, tier, signal, days_to_delivery_fastest, days_in_current_signal, trend,
      buybox_seller, is_expected_seller, delivery_message, captured_at, check_url)
      AS Tuple(region_code String, tier String, signal String, days_to_delivery_fastest Nullable(Int16),
        days_in_current_signal UInt16, trend String, buybox_seller String, is_expected_seller Nullable(UInt8),
        delivery_message String, captured_at Nullable(DateTime64(3, 'UTC')), check_url String))) AS regions
  FROM sig
  GROUP BY company_id, marketplace_id, asin, capture_date
) AS d ON d.d_company_id = r.company_id AND d.d_marketplace_id = r.marketplace_id AND d.d_asin = r.asin AND d.d_capture_date = r.capture_date
${TRACKED_JOIN(ids, 'r')}
${TITLE_JOIN(ids, 'r')}
WHERE ${where.length ? where.join('\n  AND ') : '1'}`;
  const orderBy = {
    severity_score: 'severity_score DESC, tier_rank DESC, asin',
    days_in_current_signal: 'days_in_current_signal DESC, severity_score DESC, asin',
    tier_rank: 'tier_rank DESC, severity_score DESC, asin',
    asin: 'asin, capture_date',
  }[sort];
  return { filtered, orderBy };
}

export function registerDeliveryMonitorListSignalsTool(registry: ToolRegistry) {
  registry.register({
    name: 'delivery_monitor_list_signals',
    description:
      'Main Amazon Delivery Monitor query: the Red / Yellow / Green delivery signal per tracked ASIN, captured daily per region of the ASIN\'s own Amazon marketplace ' +
      '(US defaults EAST 10001, CENTRAL 60601, WEST 90210; other marketplaces one or two metros each, e.g. UK_LONDON, DE_BERLIN, JP_TOKYO; all at 10:00 local). ' +
      'Filter with marketplace=[UK] etc.; rows carry marketplace and marketplace_id, and the overall signal and pattern are computed within one marketplace. ' +
      "view='asin' (default) returns one rollup row per ASIN (overall_signal = worst region, pattern NATIONWIDE_FAST | REGIONAL_GAP | NATIONWIDE_SLOW | STOCKOUT | MIXED, severity_score 0-100) with a regions[] breakdown; " +
      "view='region' returns one row per ASIN x region. Tiers: SAME_DAY, ONE_DAY, TWO_DAY, STANDARD, SLOW, BACKORDER, NO_BUYBOX, OUT_OF_STOCK, UNKNOWN (grey, failed capture). " +
      'Every row carries delivery_message, captured_at and check_url (what Amazon showed). Response counts_by_signal gives e.g. 12 red / 30 yellow / 258 green. ' +
      'Examples: red in the West today -> view=region, region_code=[WEST], signal=[red], signal_changed=true. ' +
      'Not same-day or next-day anywhere -> view=region, tier=[TWO_DAY,STANDARD,SLOW,BACKORDER,NO_BUYBOX,OUT_OF_STOCK]. ' +
      'Regional gap for 3+ days -> pattern=[REGIONAL_GAP], min_days_in_signal=3. ' +
      'Lost buy box this week -> view=region, tier=[NO_BUYBOX], date_from=<7 days ago>.',
    isConsequential: false,
    inputSchema,
    outputSchema: { type: 'object', additionalProperties: true },
    execute: async (args, context) => {
      const parsed = inputSchema.parse(args);
      const companyIds = await allowedCompanyIds(parsed.company_ids, context);
      if (companyIds.length === 0) return notAuthorized({ items: [] });
      const { filtered, orderBy } = buildListSignalsSql(parsed, companyIds);
      const limit = parsed.limit ?? 100;
      const [items, counts] = await Promise.all([
        query(`${filtered}\nORDER BY ${orderBy}\nLIMIT ${limit}`),
        query(`SELECT signal, count() AS n FROM (${filtered}) GROUP BY signal`),
      ]);
      const countsBySignal: Record<string, number> = { red: 0, yellow: 0, green: 0, grey: 0 };
      for (const c of counts) countsBySignal[String(c.signal)] = Number(c.n);
      const total = Object.values(countsBySignal).reduce((a, b) => a + b, 0);
      const dates = Array.from(new Set(items.map((i) => String(i.capture_date)))).sort();
      return {
        view: parsed.view ?? 'asin',
        capture_dates: dates,
        counts_by_signal: countsBySignal,
        total_matching: total,
        returned: items.length,
        truncated: total > items.length,
        items: withMarketplaceLabel(items),
      };
    },
  });
}
