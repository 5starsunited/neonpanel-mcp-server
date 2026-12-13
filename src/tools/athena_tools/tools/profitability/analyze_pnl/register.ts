import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { runLakehouseQuery } from '../../../../../clients/lakehouse';
import { AppError } from '../../../../../lib/errors';
import type { ToolExecutionContext, ToolRegistry, ToolSpecJson } from '../../../../types';
import { loadTextFile } from '../../../runtime/load-assets';
import { renderSqlTemplate } from '../../../runtime/render-sql';
import { readProfitabilityCoverage } from '../get_data_coverage/register';
import {
  allocationMetadata,
  profitabilitySource,
  buildReportFilters,
  commonFiltersSchema,
  getAuthorizedCompanyIds,
  normalizeLakehouseTimestamp,
  parseLakehouseNumber,
  resolveMonthRange,
  sqlStringLiteral,
} from '../_shared';

const GROUP_EXPRESSIONS = {
  none: "'all'",
  company: 'CAST(f.company_id AS varchar)',
  channel: "coalesce(f.channel, '(unknown)')",
  marketplace: "coalesce(f.marketplace, '(unknown)')",
  brand: "coalesce(f.brand, '(unknown)')",
  product_family: "coalesce(f.product_family, '(unknown)')",
  fulfilment_channel: "coalesce(f.fulfilment_channel, '(unknown)')",
} as const;

const MONEY_COLUMNS = {
  net_revenue: 'net_revenue',
  cogs: 'cogs',
  gross_margin: 'gross_margin_cm1',
  amazon_fees: 'amazon_fees',
  referral_fees: 'amazon_referral_fees',
  fba_fulfilment_fees: 'fba_fulfilment_fees',
  other_amazon_fees: 'amazon_other_fees',
  cm2: 'contribution_margin_2_cm2',
  amazon_ads: 'amazon_ads',
  ads_paid_by_card: 'ads_expenses_paid_by_card',
  cm3: 'contribution_margin_3_cm3',
  fulfilment_cost: 'fulfilment_cost',
  fba_storage_fees: 'fba_storage_fee',
  three_pl_storage_fees: 'three_pl_storage_fee',
  forwarding: 'forwarding_services',
  other_expenses: 'other_expenses',
  operating_expenses_other: 'operating_expenses_other',
  net_income: 'net_income',
  margin_before_ads: 'margin_before_ads',
  ppc_sales: 'ppc_sales',
  organic_sales: 'organic_sales',
} as const;

const REVENUE_BREAKDOWN_COLUMNS = {
  sales_product: 'sales_product',
  sales_shipping: 'sales_shipping_gift_wrap',
  refunds: 'refunded_amount',
  promo_discounts: 'promo_discounts',
  reimbursements: 'reimbursments',
} as const;

const UNIT_COLUMNS = {
  net_sold_units: 'net_sold_units',
  sold_units: 'sold_units',
  refunded_units: 'refunded_units',
} as const;

const inputSchema = z
  .object({
    query: z
      .object({
        filters: commonFiltersSchema,
        group_by: z
          .enum([
            'none',
            'company',
            'channel',
            'marketplace',
            'brand',
            'product_family',
            'fulfilment_channel',
          ])
          .default('none'),
        periodicity: z.enum(['month', 'none']).default('month'),
        measure_basis: z.enum(['total', 'per_unit', 'both']).default('total'),
        min_units_for_per_unit: z.coerce.number().min(0).default(5),
        include_revenue_breakdown: z.boolean().default(false),
        limit: z.coerce.number().int().min(1).max(500).default(200),
      })
      .strict(),
  })
  .strict();

type Input = z.infer<typeof inputSchema>;

export function buildAnalyzePnlSql(input: {
  companyIds: number[];
  months: { start: string; end: string };
  channels?: string[];
  marketplaces?: string[];
  brands?: string[];
  productFamilies?: string[];
  skus?: string[];
  childAsins?: string[];
  parentAsins?: string[];
  amountView: Input['query']['filters']['amount_view'];
  includeUnallocated: boolean;
  groupBy: keyof typeof GROUP_EXPRESSIONS;
  periodicity: 'month' | 'none';
  currency: 'usd' | 'native';
  limit: number;
  includeRevenueBreakdown: boolean;
}) {
  const template = fs.readFileSync(path.join(__dirname, 'query.sql'), 'utf8');
  const moneyColumns = input.includeRevenueBreakdown
    ? { ...MONEY_COLUMNS, ...REVENUE_BREAKDOWN_COLUMNS }
    : MONEY_COLUMNS;
  const expressions = [
    ...Object.entries(moneyColumns).map(([field, column]) => {
      const value =
        input.currency === 'native'
          ? `CASE WHEN currency_rate IS NULL OR currency_rate = 0 THEN 0e0 ELSE coalesce(CAST(${column} AS double), 0e0) / CAST(currency_rate AS double) END`
          : `coalesce(CAST(${column} AS double), 0e0)`;
      return `sum(${value}) AS ${field}`;
    }),
    ...Object.entries(UNIT_COLUMNS).map(
      ([field, column]) => `sum(coalesce(CAST(${column} AS double), 0e0)) AS ${field}`,
    ),
    `count_if(currency_rate IS NULL OR currency_rate = 0) AS fx_incomplete_rate_rows`,
  ];

  return renderSqlTemplate(template, {
    profitability_source: profitabilitySource(input),
    period_expression:
      input.periodicity === 'month' ? "strftime(f.transaction_date, '%Y-%m')" : "'range'",
    group_expression: GROUP_EXPRESSIONS[input.groupBy],
    currency_expression: input.currency === 'usd' ? "'USD'" : "coalesce(f.currency, 'UNKNOWN')",
    where_clause: buildReportFilters(input),
    aggregate_expressions: expressions.join(',\n    '),
    limit_plus_one: input.limit + 1,
  });
}

export function registerProfitabilityAnalyzePnlTool(registry: ToolRegistry) {
  const specJson = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'tool.json'), 'utf8'),
  ) as ToolSpecJson;

  registry.register({
    name: specJson.name,
    description: specJson.description,
    isConsequential: false,
    inputSchema,
    outputSchema: specJson.outputSchema,
    specJson,
    execute: async (args: Input, context: ToolExecutionContext) => {
      const { query } = inputSchema.parse(args);
      const monthRange = resolveMonthRange(query.filters.months);
      const permittedCompanyIds = await getAuthorizedCompanyIds(
        context.userToken,
        query.filters.company_ids,
      );
      const sql = buildAnalyzePnlSql({
        companyIds: permittedCompanyIds,
        months: monthRange,
        channels: query.filters.channels,
        marketplaces: query.filters.marketplaces,
        brands: query.filters.brands,
        productFamilies: query.filters.product_families,
        skus: query.filters.skus,
        childAsins: query.filters.child_asins,
        parentAsins: query.filters.parent_asins,
        amountView: query.filters.amount_view,
        includeUnallocated: query.filters.include_unallocated,
        groupBy: query.group_by,
        periodicity: query.periodicity,
        currency: query.filters.currency,
        limit: query.limit,
        includeRevenueBreakdown: query.include_revenue_breakdown,
      });

      const result = await runLakehouseQuery({
        query: sql,
        companyIds: permittedCompanyIds,
        months: monthRange,
        maxRows: query.limit + 1,
        maxWaitMs: 120_000,
      });
      const truncated = result.rows.length > query.limit;
      const rows = result.rows.slice(0, query.limit);
      const snapshotAt = rows.length > 0
        ? normalizeLakehouseTimestamp(rows[0]?.snapshot_at)
        : await readLatestSnapshot(permittedCompanyIds, monthRange);
      if (!snapshotAt) {
        throw new AppError('The Profitability serving model has no available snapshot.', {
          status: 503,
          code: 'profitability_snapshot_unavailable',
        });
      }
      const items = rows.map((row) =>
        normalizePnlRow(row, {
          currency: query.filters.currency,
          includeRevenueBreakdown: query.include_revenue_breakdown,
          measureBasis: query.measure_basis,
          minUnitsForPerUnit: query.min_units_for_per_unit,
        }),
      );
      const coverage = await readProfitabilityCoverage({
        includeBreakdown: false,
        companyIds: permittedCompanyIds,
        months: monthRange,
        snapshotAt,
      });

      return {
        items,
        meta: {
          snapshot_at: snapshotAt,
          amount_view: query.filters.amount_view,
          ...allocationMetadata(query.filters),
          currency: query.filters.currency,
          group_by: query.group_by,
          periodicity: query.periodicity,
          truncated,
          row_count: items.length,
          coverage: coverage.companies,
          coverage_status: coverage.meta.coverage_status,
          data_through: coverage.meta.data_through,
          model_checks: coverage.meta.model_checks,
          unallocated_share: coverage.meta.unallocated_share,
          exceptions_snapshot_alignment: coverage.meta.exceptions_snapshot_alignment,
          query: {
            company_count: permittedCompanyIds.length,
            months: monthRange,
            channels: query.filters.channels ?? [],
            marketplaces: query.filters.marketplaces ?? [],
            brands: query.filters.brands ?? [],
            product_families: query.filters.product_families ?? [],
            skus: query.filters.skus ?? [],
            child_asins: query.filters.child_asins ?? [],
            parent_asins: query.filters.parent_asins ?? [],
          },
          ...(query.filters.currency === 'native' &&
          rows.some((row) => parseLakehouseNumber(row.fx_incomplete_rate_rows, 'fx_incomplete_rate_rows') > 0)
            ? {
                warning:
                  'Native-currency totals are null for groups containing a missing or zero FX rate; inspect the source data before using those values.',
              }
            : {}),
        },
      };
    },
  });
}

type PnlNormalizationOptions = {
  currency: 'usd' | 'native';
  includeRevenueBreakdown: boolean;
  measureBasis: 'total' | 'per_unit' | 'both';
  minUnitsForPerUnit: number;
};

export function normalizePnlRow(
  row: Record<string, unknown>,
  options: PnlNormalizationOptions,
) {
  const values: Record<string, number | null> = {};
  const fxIncomplete =
    options.currency === 'native' &&
    parseLakehouseNumber(row.fx_incomplete_rate_rows, 'fx_incomplete_rate_rows') > 0;

  const columns = options.includeRevenueBreakdown
    ? { ...MONEY_COLUMNS, ...REVENUE_BREAKDOWN_COLUMNS }
    : MONEY_COLUMNS;

  for (const field of Object.keys(columns)) {
    values[field] = fxIncomplete ? null : parseLakehouseNumber(row[field], field);
  }

  for (const field of Object.keys(UNIT_COLUMNS)) {
    values[field] = parseLakehouseNumber(row[field], field);
  }

  const netRevenue = values.net_revenue ?? 0;
  const netIncome = values.net_income ?? 0;
  const netSoldUnits = values.net_sold_units ?? 0;
  const grossMargin = values.gross_margin ?? 0;
  const amazonAds = values.amazon_ads ?? 0;
  const ppcSales = values.ppc_sales ?? 0;
  const soldUnits = values.sold_units ?? 0;

  const item: Record<string, unknown> = {
    period: row.period,
    group_value: row.group_value,
    currency: row.currency,
    ...(options.measureBasis === 'per_unit'
      ? Object.fromEntries(
          Object.keys(UNIT_COLUMNS).map((field) => [field, values[field]]),
        )
      : values),
    gross_margin_pct: fxIncomplete ? null : ratio(grossMargin, netRevenue),
    net_margin_pct: fxIncomplete ? null : ratio(netIncome, netRevenue),
    tacos: fxIncomplete ? null : ratio(amazonAds, netRevenue),
    acos: fxIncomplete ? null : ratio(amazonAds, ppcSales),
    refund_rate: ratio(-(values.refunded_units ?? 0), soldUnits),
    waterfall_check: fxIncomplete
      ? null
      : (values.net_revenue ?? 0) -
        (values.cogs ?? 0) -
        (values.amazon_fees ?? 0) -
        (values.fulfilment_cost ?? 0) -
        (values.amazon_ads ?? 0) -
        (values.other_expenses ?? 0) -
        (values.operating_expenses_other ?? 0) -
        (values.net_income ?? 0),
    fx_incomplete_rate_rows: parseLakehouseNumber(
      row.fx_incomplete_rate_rows,
      'fx_incomplete_rate_rows',
    ),
  };

  if (options.measureBasis !== 'total') {
    const perUnitStatus =
      netSoldUnits <= 0
        ? netSoldUnits < 0
          ? 'negative_units'
          : 'no_units'
        : netSoldUnits < options.minUnitsForPerUnit
          ? 'below_min_units'
          : 'available';
    item.per_unit_status = perUnitStatus;
    for (const field of Object.keys(values)) {
      if (field in UNIT_COLUMNS) continue;
      const amount = values[field];
      item[`${field}_per_unit`] =
        perUnitStatus === 'available' && amount !== null
          ? amount / netSoldUnits
          : null;
    }
  }

  return item;
}

function ratio(numerator: number, denominator: number): number | null {
  return denominator === 0 ? null : numerator / denominator;
}

async function readLatestSnapshot(
  companyIds: number[],
  months: { start: string; end: string },
): Promise<string | null> {
  const result = await runLakehouseQuery({
    query:
      'SELECT CAST(max(snapshot_at) AS varchar) AS snapshot_at FROM lh_marts.amazon_profitability_checks',
    companyIds,
    months,
    maxRows: 1,
  });
  return normalizeLakehouseTimestamp(result.rows[0]?.snapshot_at);
}
