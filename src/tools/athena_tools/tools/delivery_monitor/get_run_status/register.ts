import { z } from 'zod';
import type { ToolRegistry } from '../../../../types';
import {
  activeRegions,
  activeTrackedCount,
  allowedCompanyIds,
  companyIdsSql,
  dateLiteral,
  derivedMonthlyBudget,
  isoDateSchema,
  loadRegionRows,
  loadSettings,
  monthToDateSpend,
  notAuthorized,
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
  tasks_posted, tasks_completed, tasks_failed, tasks_unknown, tasks_skipped_budget, median_latency_sec,
  cost_usd AS run_cost_usd, length(company_ids) AS companies_sharing,
  hasAny(budget_trimmed_company_ids, [${companyIdsSql(companyIds)}]) AS budget_trimmed, notes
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
      'Amazon Delivery Monitor collection health and cost: one row per scheduled run (region, capture date, scheduled time, posted / completed / failed / unknown task counts, median latency, run cost, budget trimming), ' +
      'plus per company the month-to-date spend against monthly_budget_usd and the active tracked ASIN count. ' +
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
      const budgets = await Promise.all(
        companyIds.map(async (companyId) => {
          const [settings, tracked] = await Promise.all([loadSettings(companyId), activeTrackedCount(companyId)]);
          const regions = activeRegions(regionRows, companyId).length;
          const budget = settings.monthly_budget_usd ?? derivedMonthlyBudget(tracked, regions);
          const mtd = Math.round((spend.get(companyId) ?? 0) * 10000) / 10000;
          return {
            company_id: companyId,
            active_tracked_asins: tracked,
            active_regions: regions,
            month_to_date_spend_usd: mtd,
            monthly_budget_usd: Math.round(budget * 100) / 100,
            budget_source: settings.budget_source,
            budget_used_pct: budget > 0 ? Math.round((mtd / budget) * 1000) / 10 : null,
          };
        }),
      );
      return { budgets, runs };
    },
  });
}
