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
} from '../_shared';

function asinGrouping(first: 'child_asin' | 'parent_asin') {
  const second = first === 'child_asin' ? 'parent_asin' : 'child_asin';
  return {
    value: `CASE WHEN coalesce(f.inventory_id, 0) = 0 THEN '(unallocated)'
      ELSE coalesce(f.${first}, f.${second}, f.sku, CAST(f.inventory_id AS varchar)) END`,
    basis: `CASE WHEN coalesce(f.inventory_id, 0) = 0 THEN 'unallocated'
      WHEN f.${first} IS NOT NULL THEN '${first}'
      WHEN f.${second} IS NOT NULL THEN '${second}_fallback'
      WHEN f.sku IS NOT NULL THEN 'sku_fallback' ELSE 'inventory_id_fallback' END`,
  };
}

const GROUP_EXPRESSIONS = {
  sku: "CASE WHEN coalesce(f.inventory_id, 0) = 0 THEN '(unallocated)' ELSE concat(CAST(f.inventory_id AS varchar), '|', coalesce(f.sku, ''), '|', coalesce(f.marketplace, '')) END",
  child_asin: asinGrouping('child_asin'),
  parent_asin: asinGrouping('parent_asin'),
  brand: "CASE WHEN coalesce(f.inventory_id, 0) = 0 THEN '(unallocated)' ELSE coalesce(f.brand, '(unknown)') END",
  product_family: "CASE WHEN coalesce(f.inventory_id, 0) = 0 THEN '(unallocated)' ELSE coalesce(f.product_family, '(unknown)') END",
} as const;

const MONEY_COLUMNS = {
  net_revenue: 'net_revenue',
  cogs: 'cogs',
  referral_fees: 'amazon_referral_fees',
  fba_fulfilment_fees: 'fba_fulfilment_fees',
  other_amazon_fees: 'amazon_other_fees',
  amazon_ads: 'amazon_ads',
  fba_storage_fees: 'fba_storage_fee',
  three_pl_storage_fees: 'three_pl_storage_fee',
  forwarding: 'forwarding_services',
  operating_expenses_other: 'operating_expenses_other',
  other_expenses: 'other_expenses',
  net_income: 'net_income',
  margin_before_ads: 'margin_before_ads',
} as const;

const inputSchema = z
  .object({
    query: z
      .object({
        filters: commonFiltersSchema,
        group_by: z.enum(['sku', 'child_asin', 'parent_asin', 'brand', 'product_family']).default('child_asin'),
        sort: z
          .object({
            field: z
              .enum([
                'net_income',
                'net_margin_pct',
                'net_revenue',
                'net_sold_units',
                'net_income_per_unit',
                'amazon_ads',
                'tacos',
              ])
              .default('net_income'),
            direction: z.enum(['asc', 'desc']).default('desc'),
          })
          .strict()
          .default({}),
        measure_basis: z.enum(['total', 'per_unit', 'both']).default('both'),
        min_units_for_per_unit: z.coerce.number().min(0).default(5),
        min_net_revenue: z.coerce.number().min(0).optional(),
        min_units: z.coerce.number().min(0).optional(),
        limit: z.coerce.number().int().min(1).max(500).default(50),
      })
      .strict(),
  })
  .strict();

type Input = z.infer<typeof inputSchema>;

export function buildListProductProfitabilitySql(input: {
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
  currency: 'usd' | 'native';
  sortField: Input['query']['sort']['field'];
  sortDirection: 'asc' | 'desc';
  minUnitsForPerUnit: number;
  minNetRevenue?: number;
  minUnits?: number;
  limit: number;
  snapshotAt: string;
}) {
  const template = fs.readFileSync(path.join(__dirname, 'query.sql'), 'utf8');
  const aggregateExpressions = [
    ...Object.entries(MONEY_COLUMNS).map(([field, column]) => {
      const value =
        input.currency === 'native'
          ? `CASE WHEN f.currency_rate IS NULL OR f.currency_rate = 0 THEN 0e0 ELSE coalesce(CAST(f.${column} AS double), 0e0) / CAST(f.currency_rate AS double) END`
          : `coalesce(CAST(f.${column} AS double), 0e0)`;
      return `sum(${value}) AS ${field}`;
    }),
    'sum(coalesce(CAST(f.net_sold_units AS double), 0e0)) AS net_sold_units',
    'count_if(f.currency_rate IS NULL OR f.currency_rate = 0) AS fx_incomplete_rate_rows',
  ];
  const sortExpressions: Record<Input['query']['sort']['field'], string> = {
    net_income: 'net_income',
    net_margin_pct: 'net_income / nullif(net_revenue, 0e0)',
    net_revenue: 'net_revenue',
    net_sold_units: 'net_sold_units',
    net_income_per_unit: `CASE WHEN net_sold_units >= ${numberLiteral(input.minUnitsForPerUnit)} THEN net_income / nullif(net_sold_units, 0e0) END`,
    amazon_ads: 'amazon_ads',
    tacos: 'amazon_ads / nullif(net_revenue, 0e0)',
  };
  const havingConditions = [
    input.minNetRevenue === undefined
      ? undefined
      : `sum(coalesce(CAST(f.net_revenue AS double), 0e0)) >= ${numberLiteral(input.minNetRevenue)}`,
    input.minUnits === undefined
      ? undefined
      : `sum(coalesce(CAST(f.net_sold_units AS double), 0e0)) >= ${numberLiteral(input.minUnits)}`,
  ].filter((condition): condition is string => condition !== undefined);
  const keySelectClause =
    input.groupBy === 'sku'
      ? `,\n    ${[
          'CASE WHEN coalesce(max(f.inventory_id), 0) = 0 THEN CAST(NULL AS bigint) ELSE max(f.inventory_id) END AS inventory_id',
          'CASE WHEN coalesce(max(f.inventory_id), 0) = 0 THEN CAST(NULL AS varchar) ELSE max(f.sku) END AS sku',
          'CASE WHEN coalesce(max(f.inventory_id), 0) = 0 THEN CAST(NULL AS varchar) ELSE max(f.child_asin) END AS child_asin',
          'CASE WHEN coalesce(max(f.inventory_id), 0) = 0 THEN CAST(NULL AS varchar) ELSE max(f.parent_asin) END AS parent_asin',
          'CASE WHEN coalesce(max(f.inventory_id), 0) = 0 THEN CAST(NULL AS varchar) ELSE max(f.title) END AS title',
          'CASE WHEN coalesce(max(f.inventory_id), 0) = 0 THEN CAST(NULL AS varchar) ELSE max(f.brand) END AS brand',
          'CASE WHEN coalesce(max(f.inventory_id), 0) = 0 THEN CAST(NULL AS varchar) ELSE max(f.product_family) END AS product_family',
          'CASE WHEN coalesce(max(f.inventory_id), 0) = 0 THEN CAST(NULL AS varchar) ELSE max(f.marketplace) END AS marketplace',
        ].join(',\n    ')}`
      : '';
  const grouping = GROUP_EXPRESSIONS[input.groupBy];
  const sql = renderSqlTemplate(template, {
    profitability_source: profitabilitySource(input),
    snapshot_at: normalizeSnapshotForSql(input.snapshotAt),
    where_clause: buildReportFilters({
      companyIds: input.companyIds,
      months: input.months,
      channels: input.channels,
      marketplaces: input.marketplaces,
      brands: input.brands,
      productFamilies: input.productFamilies,
      skus: input.skus,
      childAsins: input.childAsins,
      parentAsins: input.parentAsins,
      amountView: input.amountView,
      includeUnallocated: input.includeUnallocated,
    }),
    group_value_expression: typeof grouping === 'string' ? grouping : grouping.value,
    group_basis_expression: typeof grouping === 'string' ? 'NULL' : grouping.basis,
    currency_expression: input.currency === 'usd' ? "'USD'" : "coalesce(f.currency, 'UNKNOWN')",
    key_select_clause: keySelectClause,
    aggregate_expressions: aggregateExpressions.join(',\n    '),
    having_clause: havingConditions.length > 0 ? havingConditions.join(' AND ') : '1 = 1',
    sort_expression:
      input.currency === 'native' && input.sortField !== 'net_sold_units'
        ? `CASE WHEN fx_incomplete_rate_rows > 0 THEN NULL ELSE ${sortExpressions[input.sortField]} END`
        : sortExpressions[input.sortField],
    sort_direction: input.sortDirection.toUpperCase(),
    limit_plus_one: input.limit + 1,
  });
  return sql;
}

export function registerProfitabilityListProductProfitabilityTool(registry: ToolRegistry) {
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
      const months = resolveMonthRange(query.filters.months);
      const companyIds = await getAuthorizedCompanyIds(
        context.userToken,
        query.filters.company_ids,
      );
      const coverage = await readProfitabilityCoverage({ companyIds, months, includeBreakdown: false });
      const sql = buildListProductProfitabilitySql({
        companyIds,
        months,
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
        currency: query.filters.currency,
        sortField: query.sort.field,
        sortDirection: query.sort.direction,
        minUnitsForPerUnit: query.min_units_for_per_unit,
        minNetRevenue: query.min_net_revenue,
        minUnits: query.min_units,
        limit: query.limit,
        snapshotAt: coverage.meta.snapshot_at,
      });
      const result = await runLakehouseQuery({
        query: sql,
        companyIds,
        months,
        expectedSnapshotAt: coverage.meta.snapshot_at,
        maxRows: query.limit + 1,
        maxWaitMs: 120_000,
      });
      const truncated = result.rows.length > query.limit;
      const rows = result.rows.slice(0, query.limit);

      return {
        items: rows.map((row) =>
          normalizeProductRow(row, {
            currency: query.filters.currency,
            measureBasis: query.measure_basis,
            minUnitsForPerUnit: query.min_units_for_per_unit,
            groupBy: query.group_by,
          }),
        ),
        meta: {
          snapshot_at: coverage.meta.snapshot_at,
          amount_view: query.filters.amount_view,
          ...allocationMetadata(query.filters),
          currency: query.filters.currency,
          group_by: query.group_by,
          sort: query.sort,
          truncated,
          row_count: rows.length,
          coverage: coverage.companies,
          coverage_status: coverage.meta.coverage_status,
          data_through: coverage.meta.data_through,
          model_checks: coverage.meta.model_checks,
          unallocated_share: coverage.meta.unallocated_share,
          exceptions_snapshot_alignment: coverage.meta.exceptions_snapshot_alignment,
          query: {
            company_count: companyIds.length,
            months,
            channels: query.filters.channels ?? [],
            marketplaces: query.filters.marketplaces ?? [],
            brands: query.filters.brands ?? [],
            product_families: query.filters.product_families ?? [],
            skus: query.filters.skus ?? [],
            child_asins: query.filters.child_asins ?? [],
            parent_asins: query.filters.parent_asins ?? [],
          },
        },
      };
    },
  });
}

type ProductNormalizationOptions = {
  currency: 'usd' | 'native';
  measureBasis: 'total' | 'per_unit' | 'both';
  minUnitsForPerUnit: number;
  groupBy: keyof typeof GROUP_EXPRESSIONS;
};

const PRODUCT_MONEY_FIELDS = Object.keys(MONEY_COLUMNS);

export function normalizeProductRow(
  row: Record<string, unknown>,
  options: ProductNormalizationOptions,
) {
  const fxIncomplete =
    options.currency === 'native' &&
    parseLakehouseNumber(row.fx_incomplete_rate_rows, 'fx_incomplete_rate_rows') > 0;
  const measures: Record<string, number | null> = {};
  for (const field of PRODUCT_MONEY_FIELDS) {
    measures[field] = fxIncomplete ? null : parseLakehouseNumber(row[field], field);
  }
  const units = parseLakehouseNumber(row.net_sold_units, 'net_sold_units');
  const netRevenue = measures.net_revenue ?? 0;
  const netIncome = measures.net_income ?? 0;
  const amazonAds = measures.amazon_ads ?? 0;
  const item: Record<string, unknown> = {
    rank: parseLakehouseNumber(row.rank, 'rank'),
    group_value: row.group_value,
    currency: row.currency,
    ...(options.measureBasis === 'per_unit' ? {} : measures),
    net_sold_units: units,
    net_margin_pct: fxIncomplete ? null : ratio(netIncome, netRevenue),
    tacos: fxIncomplete ? null : ratio(amazonAds, netRevenue),
    cogs_missing:
      parseLakehouseNumber(row._net_revenue_usd, '_net_revenue_usd') > 0 &&
      parseLakehouseNumber(row._cogs_usd, '_cogs_usd') === 0,
    fx_incomplete_rate_rows: parseLakehouseNumber(
      row.fx_incomplete_rate_rows,
      'fx_incomplete_rate_rows',
    ),
  };

  if (options.groupBy === 'sku') {
    item.inventory_id = nullableNumber(row.inventory_id, 'inventory_id');
    item.sku = row.sku;
    item.child_asin = row.child_asin;
    item.parent_asin = row.parent_asin;
    item.title = row.title;
    item.brand = row.brand;
    item.product_family = row.product_family;
    item.marketplace = row.marketplace;
  } else if (options.groupBy === 'child_asin' || options.groupBy === 'parent_asin') {
    item.grouping_basis = row.grouping_basis;
    item.unallocated = row.grouping_basis === 'unallocated';
    item[options.groupBy] = row.grouping_basis === options.groupBy ? row.group_value : null;
    if (row.grouping_basis === 'child_asin_fallback') item.child_asin = row.group_value;
    if (row.grouping_basis === 'parent_asin_fallback') item.parent_asin = row.group_value;
    if (row.grouping_basis === 'sku_fallback') item.sku = row.group_value;
    if (row.grouping_basis === 'inventory_id_fallback') {
      item.inventory_id = parseLakehouseNumber(row.group_value, 'inventory_id');
    }
  } else {
    item[options.groupBy] = row.group_value === '(unallocated)' ? null : row.group_value;
  }

  if (options.measureBasis !== 'total') {
    const status =
      units <= 0
        ? units < 0
          ? 'negative_units'
          : 'no_units'
        : units < options.minUnitsForPerUnit
          ? 'below_min_units'
          : 'available';
    item.per_unit_status = status;
    for (const field of PRODUCT_MONEY_FIELDS) {
      const amount = measures[field];
      item[`${field}_per_unit`] =
        status === 'available' && amount !== null ? amount / units : null;
    }
  }

  if (!row.grouping_basis && row.group_value === '(unallocated)') item.unallocated = true;
  return item;
}

function nullableNumber(value: unknown, fieldName: string): number | null {
  return value === null ? null : parseLakehouseNumber(value, fieldName);
}

function normalizeSnapshotForSql(value: string): string {
  const normalized = normalizeLakehouseTimestamp(value);
  if (!normalized) {
    throw new AppError('A Profitability snapshot is required for product ranking.', {
      status: 503,
      code: 'profitability_snapshot_unavailable',
    });
  }
  return normalized;
}

function numberLiteral(value: number): string {
  if (!Number.isFinite(value)) {
    throw new AppError('Product ranking thresholds must be finite numbers.', {
      status: 400,
      code: 'invalid_profitability_threshold',
    });
  }
  return String(value);
}

function ratio(numerator: number, denominator: number): number | null {
  return denominator === 0 ? null : numerator / denominator;
}
