import { z } from 'zod';
import type { ToolRegistry } from '../../../../types';
import {
  allowedCompanyIds,
  asinSchema,
  companyIdsSql,
  dateLiteral,
  inList,
  isoDateSchema,
  notAuthorized,
  query,
  regionCodeSchema,
  sqlStringLiteral,
} from '../_common';

const MAX_DAYS = 90;

export const inputSchema = z
  .object({
    company_ids: z.array(z.coerce.number().int().min(1)).min(1),
    asin: z.array(asinSchema).min(1).max(20),
    date_from: isoDateSchema.optional().describe('Default: 30 days before date_to.'),
    date_to: isoDateSchema.optional().describe('Default: today.'),
    region_code: z.array(regionCodeSchema).optional(),
    include_offers: z.boolean().default(false).optional().describe('Adds every offer Amazon listed (seller, condition, price, message).'),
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
  company_id, asin, region_code, zip, capture_date, captured_at, tier, tier_rank, signal,
  days_to_delivery_fastest, days_to_delivery_standard, delivery_message, delivery_price,
  buybox_seller, is_expected_seller, buybox_price, offer_count, used_offer_count,
  prev_signal, signal_changed, trend, days_in_current_signal, snapshot_task_id, check_url, parse_confidence
FROM analytics.dm_daily_signals FINAL
WHERE company_id IN (${companyIdsSql(companyIds)})
  AND asin IN (${asins.map(sqlStringLiteral).join(', ')})
  AND capture_date BETWEEN ${dateLiteral(from)} AND ${dateLiteral(to)}
  AND (${inList('region_code', regions)})
ORDER BY company_id, asin, capture_date, region_code`;
}

export function registerDeliveryMonitorGetAsinHistoryTool(registry: ToolRegistry) {
  registry.register({
    name: 'delivery_monitor_get_asin_history',
    description:
      'Daily Amazon Delivery Monitor timeline for up to 20 ASINs (max 90 days): one row per day x region with tier, signal, trend and the raw delivery message. ' +
      'include_offers=true adds every offer Amazon listed that day (seller, condition, price, delivery message, Prime).',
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

      const items = await query(buildHistorySql(companyIds, parsed.asin, from, to, parsed.region_code));
      if (parsed.include_offers) {
        const taskIds = Array.from(new Set(items.map((i) => String(i.snapshot_task_id ?? '')).filter(Boolean)));
        if (taskIds.length > 0) {
          const offers = await query(
            `SELECT task_id, offer_rank, is_main_offer, seller_name, condition, price, currency, delivery_date,\n` +
              `  fastest_date_from, fastest_date_to, delivery_message, delivery_price, is_prime_eligible\n` +
              `FROM analytics.dm_offers FINAL\n` +
              `WHERE capture_date BETWEEN ${dateLiteral(from)} AND ${dateLiteral(to)}\n` +
              `  AND task_id IN (${taskIds.map(sqlStringLiteral).join(', ')})\n` +
              `ORDER BY task_id, offer_rank`,
          );
          const byTask = new Map<string, Array<Record<string, unknown>>>();
          for (const o of offers) {
            const id = String(o.task_id);
            const { task_id: _ignored, ...rest } = o;
            byTask.set(id, [...(byTask.get(id) ?? []), rest]);
          }
          for (const i of items) i.offers = byTask.get(String(i.snapshot_task_id)) ?? [];
        }
      }
      return { date_from: from, date_to: to, items };
    },
  });
}
