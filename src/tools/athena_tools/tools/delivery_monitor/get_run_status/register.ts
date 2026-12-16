import { z } from 'zod';
import type { ToolRegistry } from '../../../../types';
import {
  activeTrackedCounts,
  TODAY_SQL,
  allowedCompanyIds,
  companyIdsSql,
  dateLiteral,
  daysAgoSql,
  isoDateSchema,
  loadRegionRows,
  monthToDateSpend,
  notAuthorized,
  projectedMonthlyCostByMarket,
  query,
  regionsInUse,
  withMarketplaceLabel,
} from '../_common';
import { marketFor } from '../_markets';
import { dmCurrent, tsOut } from '../_state';

export const inputSchema = z
  .object({
    company_ids: z.array(z.coerce.number().int().min(1)).min(1),
    date_from: isoDateSchema.optional().describe('Default: 7 days ago.'),
    date_to: isoDateSchema.optional().describe('Default: today.'),
  })
  .strict();

export function buildRunsSql(companyIds: number[], from?: string, to?: string): string {
  return `-- delivery_monitor_get_run_status
SELECT
  run_id, region_code, marketplace_id, zip, location_code, timezone, capture_date,
  ${tsOut('scheduled_for')} AS scheduled_for, ${tsOut('started_at')} AS started_at, ${tsOut('finished_at')} AS finished_at, status,
  tasks_posted, tasks_completed, tasks_failed, tasks_unknown, median_latency_sec,
  cost_usd AS run_cost_usd, cardinality(company_ids) AS companies_sharing, notes
FROM ${dmCurrent('dm_runs')}
WHERE arrays_overlap(company_ids, CAST(ARRAY[${companyIdsSql(companyIds)}] AS ARRAY(bigint)))
  AND capture_date >= ${from ? dateLiteral(from) : daysAgoSql(7)}
  AND capture_date <= ${to ? dateLiteral(to) : TODAY_SQL}
ORDER BY capture_date DESC, scheduled_for DESC`;
}

export function registerDeliveryMonitorGetRunStatusTool(registry: ToolRegistry) {
  registry.register({
    name: 'delivery_monitor_get_run_status',
    description:
      'Amazon Delivery Monitor collection health and cost: one row per scheduled run (region, marketplace, capture date, scheduled time, posted / completed / failed / unknown task counts, median latency, run cost), ' +
      'plus per company the month-to-date spend (scheduled share + ad-hoc checks), the active tracked ASINs per marketplace and the regions actually captured (those of marketplaces with tracked ASINs), and the projected monthly cost of the daily schedule at each region\'s speed. ' +
      'Runs are shared across companies tracking the same region; month_to_date_spend_usd is this company\'s share.',
    isConsequential: false,
    inputSchema,
    outputSchema: { type: 'object', additionalProperties: true },
    execute: async (args, context) => {
      const parsed = inputSchema.parse(args);
      const companyIds = await allowedCompanyIds(parsed.company_ids, context);
      if (companyIds.length === 0) return notAuthorized({ runs: [] });
      const [runs, spend, regionRows] = await Promise.all([
        query(buildRunsSql(companyIds, parsed.date_from, parsed.date_to)),
        monthToDateSpend(companyIds),
        loadRegionRows(companyIds),
      ]);
      const companies = await Promise.all(
        companyIds.map(async (companyId) => {
          const tracked = await activeTrackedCounts(companyId);
          // Only regions of marketplaces with tracked ASINs are captured (and cost anything).
          const regions = regionsInUse(regionRows, companyId, new Set(tracked.keys()));
          return {
            company_id: companyId,
            active_tracked_asins: Array.from(tracked.values()).reduce((a, b) => a + b, 0),
            active_tracked_asins_by_marketplace: Object.fromEntries(
              Array.from(tracked.entries()).map(([id, n]) => [marketFor(id)?.country ?? id, n]),
            ),
            active_regions: regions.map((r) => ({
              region_code: r.region_code,
              marketplace: marketFor(r.marketplace_id)?.country ?? r.marketplace_id,
              speed: r.speed,
            })),
            month_to_date_spend_usd: Math.round((spend.get(companyId) ?? 0) * 10000) / 10000,
            projected_monthly_cost_usd: projectedMonthlyCostByMarket(tracked, regions),
          };
        }),
      );
      return { spend: companies, runs: withMarketplaceLabel(runs) };
    },
  });
}
