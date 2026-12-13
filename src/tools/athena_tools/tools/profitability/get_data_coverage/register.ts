import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { runLakehouseQuery } from '../../../../../clients/lakehouse';
import { AppError } from '../../../../../lib/errors';
import type { ToolExecutionContext, ToolRegistry, ToolSpecJson } from '../../../../types';
import { loadTextFile } from '../../../runtime/load-assets';
import { renderSqlTemplate } from '../../../runtime/render-sql';
import {
  getAuthorizedCompanyIds,
  normalizeLakehouseTimestamp,
  parseLakehouseNumber,
  resolveMonthRange,
  sqlNumberList,
  type MonthRange,
} from '../_shared';

const inputSchema = z
  .object({
    query: z
      .object({
        filters: z
          .object({
            company_ids: z.array(z.coerce.number().int().positive()).min(1).max(100).optional(),
            months: z
              .object({
                start: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
                end: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
              })
              .strict()
              .optional(),
          })
          .strict()
          .default({}),
      })
      .strict()
      .default({}),
  })
  .strict();

type Input = z.infer<typeof inputSchema>;
type CoverageRequest = {
  companyIds: number[];
  months: MonthRange;
  snapshotAt?: string;
  includeBreakdown?: boolean;
};

export function allocationBreakdown(row: Record<string, unknown>) {
  const measures = {
    net_revenue: 'net_revenue',
    net_sold_units: 'net_sold_units',
    amazon_ads: 'ads_usd',
    amazon_fees: 'amazon_fees',
    referral_fees: 'amazon_referral_fees',
    fba_fulfilment_fees: 'fba_fulfilment_fees',
    other_amazon_fees: 'amazon_other_fees',
    fba_storage_fees: 'fba_storage_fee',
    three_pl_storage_fees: 'three_pl_storage_fee',
    forwarding: 'forwarding_services',
    operating_expenses_other: 'operating_expenses_other',
    other_expenses: 'other_expenses',
    net_income: 'net_income',
  };
  return Object.fromEntries(Object.entries(measures).map(([name, column]) => {
    const total = parseLakehouseNumber(row[`total_${column}`], `total_${column}`);
    const unallocated = parseLakehouseNumber(row[`unallocated_${column}`], `unallocated_${column}`);
    return [name, {
      total,
      allocated: total - unallocated,
      unallocated,
      unallocated_share: total === 0 ? null : unallocated / total,
    }];
  }));
}

export async function readProfitabilityCoverage({
  companyIds,
  months,
  snapshotAt,
  includeBreakdown = true,
}: CoverageRequest) {
  if (companyIds.length > 100) {
    throw new AppError('Specify at most 100 companies for a coverage request.', {
      status: 400,
      code: 'profitability_coverage_company_limit',
    });
  }

  const snapshotExpression = snapshotAt
    ? `TIMESTAMP '${normalizeLakehouseTimestamp(snapshotAt)}'`
    : '(SELECT max(snapshot_at) FROM lh_marts.amazon_profitability_checks)';
  const template = await loadTextFile(path.join(__dirname, 'query.sql'));
  const query = renderSqlTemplate(template, {
    snapshot_expression: snapshotExpression,
    company_ids_sql: sqlNumberList(companyIds),
    start_month: months.start,
    end_exclusive_month: nextMonth(months.end),
  });

  const result = await runLakehouseQuery({
    query,
    companyIds,
    months,
    includeNextPostingMonth: includeBreakdown,
    expectedSnapshotAt: snapshotAt,
    maxRows: companyIds.length * monthCount(months) + companyIds.length + 1,
    maxWaitMs: 120_000,
  });
  const rows = result.rows;
  const snapshotValues = new Set(
    rows
      .map((row) => normalizeLakehouseTimestamp(row.snapshot_at))
      .filter((value): value is string => value !== null),
  );
  if (snapshotValues.size !== 1) {
    throw new AppError('Lakehouse coverage query did not return one consistent snapshot.', {
      status: 502,
      code: 'profitability_coverage_snapshot_inconsistent',
    });
  }

  const actualSnapshot = Array.from(snapshotValues)[0];
  if (snapshotAt && actualSnapshot !== normalizeLakehouseTimestamp(snapshotAt)) {
    throw new AppError('The Profitability snapshot changed while the tool was reading coverage.', {
      status: 409,
      code: 'profitability_snapshot_changed',
    });
  }

  const companies = new Map<number, Record<string, unknown> & {
    company_id: number;
    company_months: Array<Record<string, unknown>>;
    channels: Array<{ channel: string; first_month: string }>;
  }>();

  for (const row of rows) {
    const companyId = row.company_id === null ? null : parseLakehouseNumber(row.company_id, 'company_id');
    if (companyId === null) continue;

    let company = companies.get(companyId);
    if (!company) {
      company = {
        company_id: companyId,
        company_months: [],
        channels: [],
      };
      companies.set(companyId, company);
    }

    const allocation = {
      ...(includeBreakdown ? {
        allocation_breakdown: allocationBreakdown(row),
        storage_reconciliation: Object.fromEntries([
          'posted_storage_usd', 'shifted_to_previous_month_usd', 'received_from_next_month_usd',
          'service_month_storage_usd', 'timing_difference_usd', 'unexplained_difference_usd',
        ].map(field => [field, parseLakehouseNumber(row[field], field)])),
      } : {}),
      allocated_ads_usd: parseLakehouseNumber(row.allocated_ads_usd, 'allocated_ads_usd'),
      method_unallocated_ads_usd: parseLakehouseNumber(row.method_unallocated_ads_usd, 'method_unallocated_ads_usd'),
      total_ads_usd: parseLakehouseNumber(row.total_ads_usd, 'total_ads_usd'),
      unallocated_ads_usd: parseLakehouseNumber(row.unallocated_ads_usd, 'unallocated_ads_usd'),
      unallocated_ads_share: nullableNumber(row.unallocated_ads_share, 'unallocated_ads_share'),
      total_storage_usd: parseLakehouseNumber(row.total_storage_usd, 'total_storage_usd'),
      allocated_storage_usd: parseLakehouseNumber(row.allocated_storage_usd, 'allocated_storage_usd'),
      unallocated_storage_usd: parseLakehouseNumber(row.unallocated_storage_usd, 'unallocated_storage_usd'),
      unallocated_storage_share: nullableNumber(row.unallocated_storage_share, 'unallocated_storage_share'),
    };
    if (row.row_type === 'company') {
      const channels = parseChannelMap(row.channels_json);
      Object.assign(company, {
        first_invoice_month: row.first_invoice_month,
        last_invoice_month: row.last_invoice_month,
        invoice_count: parseLakehouseNumber(row.invoice_count, 'invoice_count'),
        bills_count: parseLakehouseNumber(row.bill_count, 'bill_count'),
        cogs_coverage_pct: nullableNumber(row.cogs_coverage_pct, 'cogs_coverage_pct'),
        exceptions_count: parseLakehouseNumber(row.exceptions_count, 'exceptions_count'),
        channels,
        ...allocation,
      });
      continue;
    }

    if (row.row_type === 'month') {
      company.company_months.push({
        month: row.month,
        status: row.coverage_status,
        invoice_count: parseLakehouseNumber(row.invoice_count, 'invoice_count'),
        bills_count: parseLakehouseNumber(row.bill_count, 'bill_count'),
        cogs_coverage_pct: nullableNumber(row.cogs_coverage_pct, 'cogs_coverage_pct'),
        exceptions_count: parseLakehouseNumber(row.exceptions_count, 'exceptions_count'),
        ...allocation,
      });
    }
  }

  for (const company of companies.values()) {
    company.months_with_invoices = company.company_months
      .filter((month) => month.status === 'invoice_present')
      .map((month) => month.month);
    company.months_bills_only = company.company_months
      .filter((month) => month.status === 'bills_only')
      .map((month) => month.month);
  }

  const companyResults = Array.from(companies.values()).sort(
    (left, right) => left.company_id - right.company_id,
  );
  const companiesWithInvoices = companyResults.filter(
    (company) => Number(company.invoice_count ?? 0) > 0,
  ).length;
  const totalAds = sumNumberProperty(companyResults, 'total_ads_usd');
  const unallocatedAds = sumNumberProperty(companyResults, 'unallocated_ads_usd');
  const totalStorage = sumNumberProperty(companyResults, 'total_storage_usd');
  const unallocatedStorage = sumNumberProperty(companyResults, 'unallocated_storage_usd');
  const checkCount = parseLakehouseNumber(rows[0]?.check_count, 'check_count');
  const checkViolations = parseLakehouseNumber(rows[0]?.check_violations, 'check_violations');

  return {
    companies: companyResults,
    meta: {
      snapshot_at: actualSnapshot,
      ...(includeBreakdown ? { allocation_basis: { amount_view: 'Allocated', currency: 'USD' } } : {}),
      data_through: rows[0]?.data_through ?? null,
      coverage_status:
        companiesWithInvoices === 0
          ? 'none'
          : companiesWithInvoices === companyIds.length
            ? 'full'
            : 'partial',
      company_count: companyIds.length,
      model_checks: {
        status: checkCount === 6 ? (checkViolations === 0 ? 'passed' : 'failed') : 'incomplete',
        checks_run: checkCount,
        violations: checkViolations,
      },
      unallocated_share: {
        amazon_ads: totalAds === 0 ? null : unallocatedAds / totalAds,
        storage: totalStorage === 0 ? null : unallocatedStorage / totalStorage,
      },
      exceptions_snapshot_alignment: 'not_exposed_by_source',
    },
  };
}

export function registerProfitabilityGetDataCoverageTool(registry: ToolRegistry) {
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
      const months = resolveMonthRange(query.filters.months, 25);
      const companyIds = await getAuthorizedCompanyIds(
        context.userToken,
        query.filters.company_ids,
      );
      return readProfitabilityCoverage({ companyIds, months });
    },
  });
}

function parseChannelMap(value: unknown): Array<{ channel: string; first_month: string }> {
  if (!value) return [];
  let parsed: unknown;
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value);
    } catch (error) {
      throw new AppError('Lakehouse returned malformed channel coverage metadata.', {
        status: 502,
        code: 'invalid_profitability_channel_coverage',
        details: error,
      });
    }
  } else {
    parsed = value;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AppError('Lakehouse returned malformed channel coverage metadata.', {
      status: 502,
      code: 'invalid_profitability_channel_coverage',
    });
  }
  return Object.entries(parsed as Record<string, unknown>).map(([channel, firstMonth]) => {
    if (typeof firstMonth !== 'string') {
      throw new AppError('Lakehouse returned malformed channel coverage metadata.', {
        status: 502,
        code: 'invalid_profitability_channel_coverage',
      });
    }
    return { channel, first_month: firstMonth };
  });
}

function nullableNumber(value: unknown, fieldName: string): number | null {
  return value === null ? null : parseLakehouseNumber(value, fieldName);
}

function sumNumberProperty(
  companies: Array<Record<string, unknown>>,
  property: string,
): number {
  return companies.reduce((sum, company) => sum + Number(company[property] ?? 0), 0);
}

function monthCount(months: MonthRange): number {
  return (
    (Number(months.end.slice(0, 4)) - Number(months.start.slice(0, 4))) * 12 +
    Number(months.end.slice(5, 7)) -
    Number(months.start.slice(5, 7)) +
    1
  );
}

function nextMonth(month: string): string {
  const date = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 1));
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}
