import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { neonPanelRequest } from '../../../../../clients/neonpanel-api';
import type { ToolRegistry, ToolSpecJson } from '../../../../types';
import { loadTextFile } from '../../../runtime/load-assets';
import { renderSqlTemplate } from '../../../runtime/render-sql';
import { logger } from '../../../../../logging/logger';
import { expandMarketplaces } from '../../../runtime/marketplaces';
import { athenaStringLiteral, runLakehouseQuery } from '../../supply_chain/lakehouse';

type CompaniesWithPermissionResponse = {
  companies?: Array<{
    company_id?: number;
    companyId?: number;
    id?: number;
  }>;
};

function athenaStringList(values: string[]): string {
  return values.map(athenaStringLiteral).join(', ');
}

/** `expression IN (...)`, or TRUE when the list is empty (no filter). */
function inListFilter(expression: string, values: string[]): string {
  return values.length === 0 ? 'TRUE' : `${expression} IN (${athenaStringList(values)})`;
}

const SORTABLE_FIELDS = [
  'class_order',
  'subclass_order',
  'summary_class',
  'summary_subclass',
  'debits',
  'credits',
  'net_amount',
  'line_count',
] as const;

const PERIODICITIES = ['none', 'day', 'week', 'month', 'quarter', 'year'] as const;
type Periodicity = (typeof PERIODICITIES)[number];

// Athena date-bucket expression over the marketplace-local posted day.
// 'none' collapses to a single NULL bucket, preserving the legacy
// (class, subclass, currency) grouping. week starts Monday (ISO, date_trunc('week')).
export const PERIOD_EXPR: Record<Periodicity, string> = {
  none: 'CAST(NULL AS date)',
  day: 'posted_date_day',
  week: "date_trunc('week', posted_date_day)",
  month: "date_trunc('month', posted_date_day)",
  quarter: "date_trunc('quarter', posted_date_day)",
  year: "date_trunc('year', posted_date_day)",
};

const querySchema = z
  .object({
    filters: z
      .object({
        company_id: z.coerce.number().int().min(1),
        report_months: z.array(z.string().regex(/^\d{4}-\d{2}$/)).min(1).optional(),
        marketplaces: z.array(z.string().min(1)).optional(),
        marketplace_codes: z.array(z.string().min(1)).optional(),
        start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        end_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        consolidation_currency: z.string().regex(/^[A-Za-z]{3}$/).optional(),
        summary_classes: z.array(z.string()).optional(),
        summary_subclasses: z.array(z.string()).optional(),
      })
      .strict()
      .superRefine((filters, ctx) => {
        const hasMonths = (filters.report_months?.length ?? 0) > 0;
        const hasStart = filters.start_date !== undefined;
        const hasEnd = filters.end_date !== undefined;

        if (!hasMonths && !(hasStart && hasEnd)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'A bounded time scope is required: provide report_months or both start_date and end_date.',
          });
        }
        if (hasStart !== hasEnd) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'start_date and end_date must be provided together.',
          });
        }
        if (filters.start_date && filters.end_date && filters.start_date > filters.end_date) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'start_date must be on or before end_date.',
          });
        }
      }),
    sort: z
      .object({
        field: z.enum(SORTABLE_FIELDS).default('class_order').optional(),
        direction: z.enum(['asc', 'desc']).default('asc').optional(),
      })
      .optional(),
    periodicity: z.enum(PERIODICITIES).default('none').optional(),
    limit: z.coerce.number().int().min(1).max(500).default(200).optional(),
  })
  .strict();

type QueryInput = z.infer<typeof querySchema>;

const inputSchema = z
  .object({
    query: querySchema.optional(),
    filters: z.unknown().optional(),
    sort: z.unknown().optional(),
    periodicity: z.unknown().optional(),
    limit: z.unknown().optional(),
  })
  .strict();

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

export type TemplateInput = {
  companyId: number;
  reportMonths: string[];
  marketplaces: string[];
  startDate?: string;
  endDate?: string;
  consolidationCurrency?: string;
  summaryClasses: string[];
  summarySubclasses: string[];
  periodicity: Periodicity;
  limitTopN: number;
  sortField: (typeof SORTABLE_FIELDS)[number];
  sortDirection: 'asc' | 'desc';
};

/** Template values for query.sql (Athena). Every string value is a quoted literal. */
export function buildTemplateData(input: TemplateInput): Record<string, string | number> {
  const marketplacesLower = input.marketplaces.map((m) => m.toLowerCase());
  return {
    company_id: Math.trunc(input.companyId),
    report_months_filter: inListFilter('r.posted_month', input.reportMonths),
    // A marketplace matches by name (case-insensitive) or by Amazon marketplace id.
    marketplaces_filter:
      input.marketplaces.length === 0
        ? 'TRUE'
        : `(lower(r.marketplace_name) IN (${athenaStringList(marketplacesLower)}) OR r.marketplace_id IN (${athenaStringList(input.marketplaces)}))`,
    start_date_filter:
      input.startDate && ISO_DAY.test(input.startDate) ? `r.posted_date_day >= DATE '${input.startDate}'` : 'TRUE',
    end_date_filter:
      input.endDate && ISO_DAY.test(input.endDate) ? `r.posted_date_day <= DATE '${input.endDate}'` : 'TRUE',
    consolidation_currency: input.consolidationCurrency
      ? `CAST(${athenaStringLiteral(input.consolidationCurrency)} AS varchar)`
      : 'CAST(NULL AS varchar)',
    summary_classes_filter: inListFilter('lower(s.summary_class)', input.summaryClasses.map((c) => c.toLowerCase())),
    summary_subclasses_filter:
      input.summarySubclasses.length === 0
        ? 'TRUE'
        : `(${input.summarySubclasses
            .map((sc) => `lower(s.summary_subclass) LIKE '%' || ${athenaStringLiteral(sc.toLowerCase())} || '%'`)
            .join(' OR ')})`,
    period_expr: PERIOD_EXPR[input.periodicity],
    limit_top_n: Math.trunc(input.limitTopN),
    sort_column: input.sortField,
    sort_direction: input.sortDirection.toUpperCase(),
  };
}

export function registerFinancialsAnalyzeFinancialTransactionsTool(registry: ToolRegistry) {
  const toolJsonPath = path.join(__dirname, 'tool.json');
  const sqlPath = path.join(__dirname, 'query.sql');

  let specJson: ToolSpecJson | undefined;
  try {
    if (fs.existsSync(toolJsonPath)) {
      specJson = JSON.parse(fs.readFileSync(toolJsonPath, 'utf8')) as ToolSpecJson;
    }
  } catch {
    specJson = undefined;
  }

  registry.register({
    name: 'financials_analyze_financial_transactions',
    description:
      'Analyzes Amazon financial transactions from processed Invoice V2, summarized into summary_class / summary_subclass (coverage limited to companies/periods loaded into Invoice V2). Supports periodicity: none (default), day, week, month, quarter, or year. Date filters use the marketplace-local posted day and are inclusive. Country aliases resolve to the exact Amazon marketplace and do not include Non-Amazon/MCF transactions.',
    isConsequential: false,
    inputSchema,
    outputSchema: specJson?.outputSchema ?? { type: 'object', additionalProperties: true },
    specJson,
    execute: async (args, context) => {
      const parsed = inputSchema.parse(args);
      const query = querySchema.parse(
        parsed.query ?? {
          filters: parsed.filters,
          sort: parsed.sort,
          periodicity: parsed.periodicity,
          limit: parsed.limit,
        },
      ) as QueryInput;

      const permissions = ['view:quicksight_group.finance-new'];

      const permStart = Date.now();
      const allPermittedCompanyIds = new Set<number>();
      for (const permission of permissions) {
        try {
          const permissionResponse = await neonPanelRequest<CompaniesWithPermissionResponse>({
            token: context.userToken,
            path: `/api/v1/permissions/${encodeURIComponent(permission)}/companies`,
          });

          const permittedCompanies = (permissionResponse.companies ?? []).filter(
            (c): c is { company_id?: number; companyId?: number; id?: number } =>
              c !== null && typeof c === 'object',
          );

          permittedCompanies.forEach((c) => {
            const id = c.company_id ?? c.companyId ?? c.id;
            if (typeof id === 'number' && Number.isFinite(id) && id > 0) {
              allPermittedCompanyIds.add(id);
            }
          });
        } catch {
          // Continue if one permission check fails.
        }
      }

      const permissionMs = Date.now() - permStart;

      const companyId = Math.trunc(query.filters.company_id);
      if (!allPermittedCompanyIds.has(companyId)) {
        return { items: [] };
      }

      const reportMonths = (query.filters.report_months ?? []).map((s) => s.trim()).filter(Boolean);
      const marketplaces = expandMarketplaces(
        ([...(query.filters.marketplaces ?? []), ...(query.filters.marketplace_codes ?? [])] as string[])
          .map((s) => s.trim())
          .filter(Boolean),
      );
      const summaryClasses = (query.filters.summary_classes ?? []).map((s) => s.trim()).filter(Boolean);
      const summarySubclasses = (query.filters.summary_subclasses ?? []).map((s) => s.trim()).filter(Boolean);
      const consolidationCurrency = query.filters.consolidation_currency?.toUpperCase();
      const limitTopN = query.limit ?? 200;
      const sortField = query.sort?.field ?? 'class_order';
      const sortDirection = query.sort?.direction ?? 'asc';
      const periodicity: Periodicity = query.periodicity ?? 'none';

      const template = await loadTextFile(sqlPath);
      const rendered = renderSqlTemplate(
        template,
        buildTemplateData({
          companyId,
          reportMonths,
          marketplaces,
          startDate: query.filters.start_date,
          endDate: query.filters.end_date,
          consolidationCurrency,
          summaryClasses,
          summarySubclasses,
          periodicity,
          limitTopN: Number(limitTopN),
          sortField,
          sortDirection,
        }),
      );

      const queryStart = Date.now();
      const result = await runLakehouseQuery(rendered, Number(limitTopN));
      const queryMs = Date.now() - queryStart;

      logger.info(
        { tool: 'financials_analyze_financial_transactions', permissionMs, queryMs, rows: result.rows?.length ?? 0 },
        'lakehouse tool phase timing',
      );

      return { items: result.rows ?? [] };
    },
  });
}
