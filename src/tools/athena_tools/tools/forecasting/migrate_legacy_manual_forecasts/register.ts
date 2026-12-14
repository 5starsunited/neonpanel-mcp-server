import { z } from 'zod';
import { runClickHouseQuery } from '../../../../../clients/clickhouse';
import { NeonPanelApiError } from '../../../../../clients/neonpanel-api';
import type { ToolRegistry } from '../../../../types';
import { resolveCompanyUuid } from '../../supply_chain/planning-rest';
import { itemErrorsByIndex, upsertForecasts } from '../write_sales_forecast/forecast-api';
import { buildMigrationPlan, MIGRATION_AUTHOR, type LegacyRow, type PriceRow } from './plan';

const inputSchema = z
  .object({
    company_id: z.coerce.number().int().min(1),
    dry_run: z.boolean().default(true).optional(),
    start_batch: z.coerce.number().int().min(0).default(0).optional(),
    max_batches: z.coerce.number().int().min(1).max(40).default(20).optional(),
  })
  .strict();

const MAX_ERRORS_PER_BATCH = 10;

export async function loadLegacyRows(companyId: number): Promise<LegacyRow[]> {
  const result = await runClickHouseQuery({
    timeoutMs: 120_000,
    query: `
SELECT inventory_id, sku, country_code, sales_channel, scenario_uuid, forecast_period, units_sold, sales_amount,
       currency, origin, author_name, toString(updated_at) AS updated_at
FROM analytics.sales_forecast FINAL
WHERE company_id = toUInt64(${companyId}) AND dataset = 'manual' AND data_type = 'forecast'
FORMAT JSON`,
  });
  return result.rows.map((row) => ({
    inventory_id: Number(row.inventory_id ?? 0),
    sku: String(row.sku ?? ''),
    country_code: String(row.country_code ?? ''),
    sales_channel: String(row.sales_channel ?? ''),
    scenario_uuid: String(row.scenario_uuid ?? ''),
    forecast_period: String(row.forecast_period ?? ''),
    units_sold: Number(row.units_sold ?? 0),
    sales_amount: row.sales_amount === null || row.sales_amount === undefined ? null : Number(row.sales_amount),
    currency: String(row.currency ?? ''),
    origin: String(row.origin ?? ''),
    author_name: String(row.author_name ?? ''),
    updated_at: String(row.updated_at ?? ''),
  }));
}

/** Average unit price per SKU and marketplace from Amazon orders; EU from EUR orders of every marketplace. */
export async function loadPrices(companyId: number): Promise<PriceRow[]> {
  const result = await runClickHouseQuery({
    timeoutMs: 120_000,
    query: `
SELECT sku, marketplace,
       sumIf(principal, recent) / nullIf(sumIf(quantity, recent), 0) AS price_365d,
       sum(principal) / nullIf(sum(quantity), 0) AS price_all
FROM (
    SELECT o.sku AS sku, arrayJoin(if(o.principal_currency = 'EUR', [m.code, 'EU'], [m.code])) AS marketplace,
           o.principal AS principal, o.ordered_quantity AS quantity,
           o.purchase_date >= now() - INTERVAL 365 DAY AS recent
    FROM analytics.order_details_v2026_current AS o
    INNER JOIN app.amazon_marketplaces AS m ON m.name = o.sales_channel
    WHERE o.company_id = toUInt64(${companyId}) AND o.ordered_quantity > 0 AND o.principal IS NOT NULL
      AND NOT startsWith(o.sales_channel, 'Non-Amazon')
)
GROUP BY sku, marketplace
FORMAT JSON`,
  });
  const toNumber = (value: unknown) => (value === null || value === undefined ? null : Number(value));
  return result.rows.map((row) => ({
    sku: String(row.sku ?? ''),
    marketplace: String(row.marketplace ?? ''),
    price_365d: toNumber(row.price_365d),
    price_all: toNumber(row.price_all),
  }));
}

export function registerForecastingMigrateLegacyManualForecastsTool(registry: ToolRegistry) {
  registry.register({
    name: 'forecasting_migrate_legacy_manual_forecasts',
    description:
      'ONE-OFF MIGRATION (admin use). Copies a company\'s manual forecasts from the old store (ClickHouse analytics.sales_forecast: Data Uploads plans and old MCP overrides, all months) into the new NeonPanel forecasts through PUT /forecasts, 500 rows per batch.\n\n' +
      'Scenario mapping: plan_actual and sales-plan-08-07-2026 -> Flat Scenario (10), growth-10-20 -> Growth 20 (8), growth-10-q4-promo -> Growth 10 (7), strategic_plan_2026 -> Strategic Growth (3); test scenarios are skipped. A missing sales_amount is estimated as units x average selling price of the SKU on the marketplace (last 365 days, else all history, else 0).\n\n' +
      'Run with dry_run=true first (default). Each batch is all-or-nothing; a rejected batch is reported and the next batches still run. When next_start_batch is not null, call again with start_batch=next_start_batch. Safe to repeat: rows already written come back as unchanged.',
    isConsequential: true,
    inputSchema,
    outputSchema: { type: 'object', additionalProperties: true },
    execute: async (args, context) => {
      const parsed = inputSchema.parse(args);
      const dryRun = parsed.dry_run ?? true;
      const startBatch = parsed.start_batch ?? 0;
      const maxBatches = parsed.max_batches ?? 20;
      const companyUuid = await resolveCompanyUuid({ company_id: parsed.company_id }, context.userToken);

      const [rows, prices] = await Promise.all([loadLegacyRows(parsed.company_id), loadPrices(parsed.company_id)]);
      const plan = buildMigrationPlan(rows, prices);
      const endBatch = Math.min(plan.batches.length, startBatch + maxBatches);

      const results = { created: 0, updated: 0, unchanged: 0, rejected_rows: 0 };
      const failedBatches: Array<Record<string, unknown>> = [];
      for (let index = startBatch; index < endBatch; index += 1) {
        const batch = plan.batches[index];
        try {
          const response = await upsertForecasts(context.userToken, companyUuid, {
            reason: batch.reason,
            origin: 'mcp',
            author_type: 'ai',
            author_name: MIGRATION_AUTHOR,
            dry_run: dryRun,
            items: batch.items,
          });
          for (const item of response.items ?? []) results[item.status] += 1;
        } catch (error) {
          if (!(error instanceof NeonPanelApiError) || error.status !== 422) throw error;
          const details = (error.details ?? {}) as { message?: unknown; errors?: unknown };
          const { byIndex, batch: batchErrors } = itemErrorsByIndex(details.errors);
          results.rejected_rows += batch.items.length;
          failedBatches.push({
            batch: index,
            rows: batch.items.length,
            marketplace: batch.marketplace,
            legacy_scenario: batch.scenario_uuid,
            errors: [
              ...batchErrors,
              ...[...byIndex.entries()].map(([row, messages]) => {
                const item = batch.items[row] ?? {};
                return `${item.inventory_id ?? item.sku} ${item.period}: ${messages.join(' ')}`;
              }),
            ].slice(0, MAX_ERRORS_PER_BATCH),
            error_rows: byIndex.size,
            ...(byIndex.size === 0 && typeof details.message === 'string' ? { message: details.message } : {}),
          });
        }
      }

      return {
        dry_run: dryRun,
        company_id: parsed.company_id,
        batches: { total: plan.batches.length, processed_from: startBatch, processed_to: endBatch - 1 },
        next_start_batch: endBatch < plan.batches.length ? endBatch : null,
        plan: plan.stats,
        results,
        failed_batches: failedBatches,
      };
    },
  });
}
