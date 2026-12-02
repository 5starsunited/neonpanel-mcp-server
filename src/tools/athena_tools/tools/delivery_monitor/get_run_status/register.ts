import { z } from 'zod';
import type { ToolRegistry } from '../../../../types';
import {
  activeRegions,
  activeTrackedCount,
  allowedCompanyIds,
  companyIdsSql,
  dateLiteral,
  isoDateSchema,
  loadRegionRows,
  monthToDateSpend,
  notAuthorized,
  projectedMonthlyCost,
  query,
} from '../_common';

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
  run_id, region_code, zip, location_code, timezone, capture_date, scheduled_for, started_at, finished_at, status,
  tasks_posted, tasks_completed, tasks_failed, tasks_unknown, median_latency_sec,
  cost_usd AS run_cost_usd, length(company_ids) AS companies_sharing, notes
FROM analytics.dm_runs FINAL
WHERE hasAny(company_ids, [${companyIdsSql(companyIds)}])
  AND capture_date >= ${from ? dateLiteral(from) : 'today() - 7'}
  AND capture_date <= ${to ? dateLiteral(to) : 'today()'}
ORDER BY capture_date DESC, scheduled_for DESC`;
}

export function registerDeliveryMonitorGetRunStatusTool(registry: ToolRegistry) {
  registry.register({
    name: 'delivery_monitor_get_run_status',
    description:
      'Amazon Delivery Monitor collection health and cost: one row per scheduled run (region, capture date, scheduled time, posted / completed / failed / unknown task counts, median latency, run cost), ' +
      'plus per company the month-to-date spend (scheduled share + ad-hoc checks), the active tracked ASIN and region counts, and the projected monthly cost of the daily schedule at each region\'s speed. ' +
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
          const tracked = await activeTrackedCount(companyId);
          const regions = activeRegions(regionRows, companyId);
          return {
            company_id: companyId,
            active_tracked_asins: tracked,
            active_regions: regions.map((r) => ({ region_code: r.region_code, speed: r.speed })),
            month_to_date_spend_usd: Math.round((spend.get(companyId) ?? 0) * 10000) / 10000,
            projected_monthly_cost_usd: projectedMonthlyCost(tracked, regions),
          };
        }),
      );
      return { spend: companies, runs };
    },
  });
}
