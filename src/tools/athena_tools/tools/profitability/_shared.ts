import { z } from 'zod';
import { neonPanelRequest } from '../../../../clients/neonpanel-api';
import { AppError } from '../../../../lib/errors';
import { expandMarketplaces } from '../../runtime/marketplaces';

const MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;
const SALES_AND_MARKETING_PERMISSION = 'view:quicksight_group.sales_and_marketing_new';

interface CompaniesWithPermissionResponse {
  companies?: Array<{ company_id?: number; companyId?: number; id?: number } | null>;
}

export const monthRangeSchema = z
  .object({
    start: z.string().regex(MONTH_PATTERN),
    end: z.string().regex(MONTH_PATTERN),
  })
  .strict();

export const commonFiltersSchema = z
  .object({
    company_ids: z.array(z.coerce.number().int().positive()).min(1).max(100),
    months: monthRangeSchema.optional(),
    channels: z.array(z.string().trim().min(1)).max(50).optional(),
    marketplaces: z.array(z.string().trim().min(1)).max(50).optional(),
    brands: z.array(z.string().trim().min(1)).max(100).optional(),
    product_families: z.array(z.string().trim().min(1)).max(100).optional(),
    skus: z.array(z.string().trim().min(1)).max(100).optional(),
    child_asins: z.array(z.string().trim().min(1)).max(100).optional(),
    parent_asins: z.array(z.string().trim().min(1)).max(100).optional(),
    currency: z.enum(['usd', 'native']).default('usd'),
    amount_view: z.enum(['Allocated', 'Original']).default('Allocated'),
    include_unallocated: z.boolean().default(true),
  })
  .strict();

export type MonthRange = { start: string; end: string };

export function resolveMonthRange(
  input: MonthRange | undefined,
  defaultMonths = 1,
  now = new Date(),
): MonthRange {
  const end = input?.end ?? formatMonth(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)));
  const start =
    input?.start ??
    formatMonth(
      new Date(
        Date.UTC(
          Number(end.slice(0, 4)),
          Number(end.slice(5, 7)) - 1 - defaultMonths + 1,
          1,
        ),
      ),
    );

  if (!MONTH_PATTERN.test(start) || !MONTH_PATTERN.test(end) || start > end) {
    throw new AppError('Invalid month range. Use ordered YYYY-MM start and end values.', {
      status: 400,
      code: 'invalid_profitability_month_range',
    });
  }

  const monthCount =
    (Number(end.slice(0, 4)) - Number(start.slice(0, 4))) * 12 +
    Number(end.slice(5, 7)) -
    Number(start.slice(5, 7)) +
    1;
  if (monthCount > 25) {
    throw new AppError('Profitability queries are limited to 25 calendar months.', {
      status: 400,
      code: 'profitability_month_range_too_large',
    });
  }

  return { start, end };
}

export async function getAuthorizedCompanyIds(
  userToken: string,
  requestedCompanyIds?: number[],
): Promise<number[]> {
  const response = await neonPanelRequest<CompaniesWithPermissionResponse>({
    token: userToken,
    path: `/api/v1/permissions/${encodeURIComponent(SALES_AND_MARKETING_PERMISSION)}/companies`,
  });

  if (!response || !Array.isArray(response.companies)) {
    throw new AppError('NeonPanel returned an invalid company-permissions response.', {
      status: 502,
      code: 'invalid_company_permissions_response',
    });
  }

  const permitted = new Set<number>();
  for (const company of response.companies) {
    if (!company || typeof company !== 'object') continue;
    const id = company.company_id ?? company.companyId ?? company.id;
    if (typeof id === 'number' && Number.isSafeInteger(id) && id > 0) permitted.add(id);
  }

  const requested = requestedCompanyIds
    ? Array.from(new Set(requestedCompanyIds.map((id) => Math.trunc(id))))
    : Array.from(permitted);
  const allowed = requested.filter((id) => permitted.has(id));

  if (allowed.length === 0) {
    throw new AppError('No requested companies are authorized for Profitability data.', {
      status: 403,
      code: 'profitability_company_access_denied',
    });
  }

  return allowed;
}

export function sqlStringLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export function sqlStringList(values: string[]): string {
  return values.length > 0 ? values.map(sqlStringLiteral).join(', ') : "''";
}

export function sqlNumberList(values: number[]): string {
  return values.map((value) => String(Math.trunc(value))).join(', ');
}

export function buildReportFilters(input: {
  companyIds: number[];
  months: MonthRange;
  channels?: string[];
  marketplaces?: string[];
  brands?: string[];
  productFamilies?: string[];
  skus?: string[];
  childAsins?: string[];
  parentAsins?: string[];
  amountView: 'Allocated' | 'Original';
  includeUnallocated: boolean;
}): string {
  const endExclusive = nextMonth(input.months.end);
  const conditions = [
    'f.is_profitability = 1',
    `f.amount_view = ${sqlStringLiteral(input.amountView)}`,
    `f.company_id IN (${sqlNumberList(input.companyIds)})`,
    `f.transaction_date >= DATE '${input.months.start}-01'`,
    `f.transaction_date < DATE '${endExclusive}-01'`,
  ];

  if (input.channels && input.channels.length > 0) {
    conditions.push(`f.channel IN (${sqlStringList(input.channels)})`);
  }

  const dimensionFilters: Array<[string, string[] | undefined]> = [
    ['brand', input.brands],
    ['product_family', input.productFamilies],
    ['sku', input.skus],
    ['child_asin', input.childAsins],
    ['parent_asin', input.parentAsins],
  ];
  for (const [column, values] of dimensionFilters) {
    if (values && values.length > 0) {
      conditions.push(`f.${column} IN (${sqlStringList(values)})`);
    }
  }

  if (input.marketplaces && input.marketplaces.length > 0) {
    const marketplaces = expandMarketplaces(input.marketplaces);
    const values = sqlStringList(marketplaces);
    conditions.push(
      `(lower(coalesce(f.marketplace, '')) IN (lower(${values.replace(/, /g, '), lower(')})) OR ` +
        `upper(coalesce(f.marketplace_country, '')) IN (upper(${values.replace(/, /g, '), upper(')})) OR ` +
        `CAST(f.marketplace_id AS varchar) IN (${values}))`,
    );
  }

  if (!input.includeUnallocated) {
    conditions.push('f.inventory_id IS NOT NULL AND f.inventory_id <> 0');
  }

  return conditions.join('\n    AND ');
}

export function parseLakehouseNumber(value: unknown, fieldName: string): number {
  if (value === null || value === undefined || value === '') return 0;
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string'
        ? Number(value.trim())
        : Number.NaN;
  if (!Number.isFinite(parsed)) {
    throw new AppError(`Lakehouse returned a non-numeric ${fieldName}.`, {
      status: 502,
      code: 'invalid_lakehouse_numeric_result',
      details: { fieldName },
    });
  }
  return parsed;
}

export function normalizeLakehouseTimestamp(value: unknown): string | null {
  if (!value) return null;
  const timestamp =
    value instanceof Date
      ? value.toISOString()
      : typeof value === 'string'
        ? value
        : null;
  if (timestamp === null) {
    throw new AppError('Lakehouse returned an invalid snapshot timestamp.', {
      status: 502,
      code: 'invalid_lakehouse_snapshot_timestamp',
    });
  }
  const normalized = timestamp.replace('T', ' ').replace(/Z$/, '');
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(normalized)) {
    throw new AppError('Lakehouse returned an invalid snapshot timestamp.', {
      status: 502,
      code: 'invalid_lakehouse_snapshot_timestamp',
    });
  }
  return normalized;
}

function nextMonth(month: string): string {
  const date = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 1));
  return formatMonth(date);
}

function formatMonth(date: Date): string {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}
