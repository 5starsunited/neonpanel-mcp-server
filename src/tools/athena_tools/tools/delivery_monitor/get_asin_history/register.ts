import { z } from 'zod';
import type { ToolRegistry } from '../../../../types';
import {
  allowedCompanyIds,
  asinSchema,
  companyIdsSql,
  dateLiteral,
  effectiveRegions,
  inList,
  isoDateSchema,
  loadRegionRows,
  loadThresholdRows,
  notAuthorized,
  query,
  regionCodeSchema,
  sqlStringLiteral,
  withMarketplaceLabel,
} from '../_common';
import { US_MARKETPLACE_ID, marketFor } from '../_markets';
import { classify, signalFor } from '../_parser';
import { thresholdsFor } from '../run_check/register';
import { dmCurrent, latestSql, tsOut } from '../_state';

const MAX_DAYS = 90;

export const inputSchema = z
  .object({
    company_ids: z.array(z.coerce.number().int().min(1)).min(1),
    asin: z.array(asinSchema).min(1).max(20),
    date_from: isoDateSchema.optional().describe('Default: 30 days before date_to.'),
    date_to: isoDateSchema.optional().describe('Default: today.'),
    region_code: z.array(regionCodeSchema).optional(),
    include_offers: z.boolean().default(false).optional().describe('Adds every offer Amazon listed (seller, condition, price, message).'),
    include_adhoc: z
      .boolean()
      .default(false)
      .optional()
      .describe('Adds adhoc_checks: every on-demand delivery_monitor_run_check in the window, kept separate from the daily items.'),
  })
  .strict();

export function resolveWindow(dateFrom: string | undefined, dateTo: string | undefined, today = new Date()) {
  const to = dateTo ?? today.toISOString().slice(0, 10);
  const toMs = Date.parse(`${to}T00:00:00Z`);
  const from = dateFrom ?? new Date(toMs - 30 * 86_400_000).toISOString().slice(0, 10);
  const days = Math.round((toMs - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
  return { from, to, days };
}

export function buildHistorySql(companyIds: number[], asins: string[], from: string, to: string, regions?: string[]) {
  return `-- delivery_monitor_get_asin_history
SELECT
  company_id, marketplace_id, asin, region_code, zip, capture_date, ${tsOut('captured_at')} AS captured_at, tier, tier_rank, signal,
  days_to_delivery_fastest, days_to_delivery_standard, delivery_message,
  delivery_message_raw, fastest_delivery_message_raw, delivery_price,
  buybox_seller, is_expected_seller, buybox_price, offer_count, used_offer_count,
  prev_signal, signal_changed, trend, days_in_current_signal, snapshot_task_id, check_url, parse_confidence
FROM ${dmCurrent('dm_daily_signals')}
WHERE company_id IN (${companyIdsSql(companyIds)})
  AND asin IN (${asins.map(sqlStringLiteral).join(', ')})
  AND capture_date BETWEEN ${dateLiteral(from)} AND ${dateLiteral(to)}
  AND (${inList('region_code', regions)})
ORDER BY company_id, marketplace_id, asin, capture_date, region_code`;
}

export function buildAdhocSql(companyIds: number[], asins: string[], from: string, to: string, zips?: string[]) {
  return `-- delivery_monitor_get_asin_history (ad-hoc)
SELECT
  run_id AS check_id, task_id, requested_by_company_id AS company_id, marketplace_id, asin, zip, location_code, capture_date,
  speed, status, ${tsOut('posted_at')} AS posted_at, ${tsOut('completed_at')} AS completed_at, ${tsOut('captured_at')} AS captured_at,
  cost_usd, check_url, response_json
FROM ${dmCurrent('dm_snapshots_raw')}
WHERE is_adhoc = 1
  AND requested_by_company_id IN (${companyIdsSql(companyIds)})
  AND asin IN (${asins.map(sqlStringLiteral).join(', ')})
  AND capture_date BETWEEN ${dateLiteral(from)} AND ${dateLiteral(to)}
  AND (${inList('zip', zips)})
ORDER BY company_id, asin, posted_at`;
}

export function buildOffersSql(taskIds: string[], from: string, to: string): string {
  return (
    `SELECT task_id, offer_rank, is_main_offer, seller_name, condition, price, currency, delivery_date,\n` +
    `  ${tsOut('fastest_date_from')} AS fastest_date_from, ${tsOut('fastest_date_to')} AS fastest_date_to,\n` +
    `  delivery_message, delivery_message_raw, fastest_delivery_message_raw,\n` +
    `  delivery_price, is_prime_eligible\n` +
    `FROM ${dmCurrent('dm_offers')}\n` +
    `WHERE capture_date BETWEEN ${dateLiteral(from)} AND ${dateLiteral(to)}\n` +
    `  AND task_id IN (${taskIds.map(sqlStringLiteral).join(', ')})\n` +
    `ORDER BY task_id, offer_rank`
  );
}

async function loadOffers(taskIds: string[], from: string, to: string) {
  const byTask = new Map<string, Array<Record<string, unknown>>>();
  if (taskIds.length === 0) return byTask;
  const offers = await query(buildOffersSql(taskIds, from, to));
  for (const o of offers) {
    const id = String(o.task_id);
    const { task_id: _ignored, ...rest } = o;
    byTask.set(id, [...(byTask.get(id) ?? []), rest]);
  }
  return byTask;
}

export function registerDeliveryMonitorGetAsinHistoryTool(registry: ToolRegistry) {
  registry.register({
    name: 'delivery_monitor_get_asin_history',
    description:
      'Daily Amazon Delivery Monitor timeline for up to 20 ASINs (max 90 days): one row per day x region with tier, signal, trend and the raw delivery message. ' +
      'Each row has delivery_message (the text the tier is parsed from) and delivery_message_raw / fastest_delivery_message_raw (exactly as returned). ' +
      'include_offers=true adds every offer Amazon listed that day (seller, condition, price, delivery messages, Prime). ' +
      'include_adhoc=true adds adhoc_checks: on-demand checks from delivery_monitor_run_check (check_id, speed, time, status, tier, signal, messages, cost), kept apart from the daily rows.',
    isConsequential: false,
    inputSchema,
    outputSchema: { type: 'object', additionalProperties: true },
    execute: async (args, context) => {
      const parsed = inputSchema.parse(args);
      const companyIds = await allowedCompanyIds(parsed.company_ids, context);
      if (companyIds.length === 0) return notAuthorized({ items: [] });
      const { from, to, days } = resolveWindow(parsed.date_from, parsed.date_to);
      if (days < 0) return { error: 'date_from must be on or before date_to.', items: [] };
      if (days > MAX_DAYS) return { error: `At most ${MAX_DAYS} days per call.`, items: [] };

      const items = withMarketplaceLabel(await query(buildHistorySql(companyIds, parsed.asin, from, to, parsed.region_code)));
      if (parsed.include_offers) {
        const taskIds = Array.from(new Set(items.map((i) => String(i.snapshot_task_id ?? '')).filter(Boolean)));
        const byTask = await loadOffers(taskIds, from, to);
        for (const i of items) i.offers = byTask.get(String(i.snapshot_task_id)) ?? [];
      }
      if (!parsed.include_adhoc) return { date_from: from, date_to: to, items };

      const regionRows = await loadRegionRows(companyIds);
      const regionByZip = new Map<string, string>();
      for (const id of companyIds) {
        for (const r of effectiveRegions(regionRows, id)) regionByZip.set(`${id}|${r.marketplace_id}|${r.zip}`, r.region_code);
      }
      const zips = parsed.region_code?.length
        ? Array.from(
            new Set(
              companyIds.flatMap((id) =>
                effectiveRegions(regionRows, id).filter((r) => parsed.region_code!.includes(r.region_code)).map((r) => r.zip),
              ),
            ),
          )
        : undefined;
      if (zips && zips.length === 0) return { date_from: from, date_to: to, items, adhoc_checks: [] };

      const [snapshots, thresholdRows, sellers] = await Promise.all([
        query(buildAdhocSql(companyIds, parsed.asin, from, to, zips)),
        loadThresholdRows(companyIds),
        query(
          // Latest version of each tracked ASIN, inactive ones included.
          `SELECT company_id, marketplace_id, asin, expected_seller\n` +
            `FROM ${latestSql('dm_tracked_asins', `company_id IN (${companyIdsSql(companyIds)})`)} AS t\n` +
            `WHERE asin IN (${parsed.asin.map(sqlStringLiteral).join(', ')})`,
        ),
      ]);
      const expected = new Map(
        sellers.map((r) => [`${r.company_id}|${r.marketplace_id || US_MARKETPLACE_ID}|${r.asin}`, String(r.expected_seller ?? '')]),
      );
      const offersByTask = parsed.include_offers
        ? await loadOffers(snapshots.filter((s) => s.status === 'ok').map((s) => String(s.task_id)), from, to)
        : undefined;
      const adhoc_checks = snapshots.map((s) => {
        const companyId = Number(s.company_id);
        const marketplaceId = String(s.marketplace_id || US_MARKETPLACE_ID);
        const t = thresholdsFor(thresholdRows, companyId);
        const result = s.response_json ? JSON.parse(String(s.response_json)) : null;
        const finished = s.status !== 'posted';
        const c = classify(result, String(s.capture_date), {
          cutoffs: t.cutoffs,
          expectedSeller: expected.get(`${companyId}|${marketplaceId}|${s.asin}`) ?? '',
          taskOk: s.status === 'ok',
          language: marketFor(marketplaceId)?.language_code,
        });
        return {
          check_id: s.check_id,
          company_id: companyId,
          marketplace: marketFor(marketplaceId)?.country ?? marketplaceId,
          marketplace_id: marketplaceId,
          asin: s.asin,
          region_code: regionByZip.get(`${companyId}|${marketplaceId}|${s.zip}`) ?? null,
          zip: s.zip,
          capture_date: s.capture_date,
          posted_at: s.posted_at,
          completed_at: s.completed_at,
          captured_at: s.captured_at,
          speed: s.speed,
          status: s.status,
          cost_usd: Number(s.cost_usd ?? 0),
          tier: finished ? c.tier : null,
          signal: finished ? signalFor(c.tier, t.tierSignals) : null,
          days_to_delivery_fastest: c.days_to_delivery_fastest,
          days_to_delivery_standard: c.days_to_delivery_standard,
          delivery_message: c.delivery_message,
          delivery_message_raw: c.delivery_message_raw,
          fastest_delivery_message_raw: c.fastest_delivery_message_raw,
          buybox_seller: c.buybox_seller,
          is_expected_seller: c.is_expected_seller,
          buybox_price: c.buybox_price,
          offer_count: c.offer_count,
          check_url: s.check_url,
          task_id: s.task_id,
          ...(offersByTask ? { offers: offersByTask.get(String(s.task_id)) ?? [] } : {}),
        };
      });
      return { date_from: from, date_to: to, items, adhoc_checks };
    },
  });
}
