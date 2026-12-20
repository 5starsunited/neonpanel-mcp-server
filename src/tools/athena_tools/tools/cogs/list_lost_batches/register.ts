import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { runAthenaQuery } from '../../../../../clients/athena';
import { neonPanelRequest } from '../../../../../clients/neonpanel-api';
import { config } from '../../../../../config';
import type { ToolExecutionContext, ToolRegistry, ToolSpecJson } from '../../../../types';
import { loadTextFile } from '../../../runtime/load-assets';
import { renderSqlTemplate } from '../../../runtime/render-sql';

interface CompaniesWithPermissionResponse {
  companies?: Array<{ company_id?: number; companyId?: number; id?: number; name?: string }>;
}

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD');

const inputSchema = z.object({
  query: z.object({
    filters: z.object({
      company_id: z.array(z.number().int().positive()).min(1).describe('Company IDs (required for partition pruning)'),
      issue: z.enum(['missing_cost', 'no_source_batch', 'all']).optional()
        .describe("missing_cost (default): landed cost 0/NULL. no_source_batch: neither IO nor AO batch. all: either."),
      sku: z.array(z.string()).optional().describe('Filter by specific SKUs'),
      inventory_id: z.array(z.number().int().positive()).optional().describe('Filter by inventory item IDs'),
      marketplace: z.array(z.string()).optional().describe('Filter by marketplace'),
      country: z.array(z.string()).optional().describe('Filter by country code'),
      revenue_abcd_class: z.array(z.enum(['A', 'B', 'C', 'D'])).optional().describe('Filter by revenue ABCD class'),
      pareto_abc_class: z.array(z.enum(['A', 'B', 'C'])).optional().describe('Filter by Pareto ABC class'),
      document_type: z.array(z.string()).optional().describe('Filter by document type, e.g. Invoice, Shipment, Transfer, Assembly Order'),
      warehouse: z.array(z.string()).optional().describe('Matches origin_warehouse or destination_warehouse'),
      start_date: isoDate.optional().describe('Start date (YYYY-MM-DD)'),
      end_date: isoDate.optional().describe('End date (YYYY-MM-DD)'),
    }).required({ company_id: true }),
    limit: z.number().int().min(1).max(10000).optional().describe('Maximum rows (default: 100)'),
    offset: z.number().int().min(0).optional().describe('Rows to skip, for paging (default: 0)'),
  }).required({ filters: true }),
}).required({ query: true });

type Input = z.infer<typeof inputSchema>;

const DEFAULT_LIMIT = 100;

const TOTAL_COLUMNS = [
  'total_rows',
  'total_units_missing_cost',
  'total_units_unestimated',
  'total_estimated_missing_cost',
  'total_carried_cost',
] as const;

function sqlList(values: string[]): string {
  return values.map((v) => `'${v.replace(/'/g, "''")}'`).join(', ');
}

function issueFilter(issue: 'missing_cost' | 'no_source_batch' | 'all'): string {
  const missingCost = 'COALESCE(ft.item_landed_cost, 0) = 0';
  const noSourceBatch = '(ft.io_batch_id IS NULL AND ft.ao_batch_id IS NULL)';
  switch (issue) {
    case 'no_source_batch':
      return noSourceBatch;
    case 'all':
      return `${missingCost} OR ${noSourceBatch}`;
    case 'missing_cost':
    default:
      return missingCost;
  }
}

function toNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function registerCogsListLostBatchesTool(registry: ToolRegistry) {
  let specJson: ToolSpecJson;

  try {
    const specPath = path.join(__dirname, 'tool.json');
    specJson = JSON.parse(fs.readFileSync(specPath, 'utf-8'));
  } catch (err) {
    console.error(`Failed to read tool spec at ${path.join(__dirname, 'tool.json')}:`, err);
    throw new Error(`Failed to load tool spec: ${err}`);
  }

  return registry.register({
    name: 'cogs_list_lost_batches',
    description: specJson.description ?? 'List FIFO transactions with missing cost or no source batch, valued by the estimated missing cost.',
    inputSchema,
    outputSchema: specJson.outputSchema as Record<string, unknown>,
    specJson,
    execute: async (input: Input, context: ToolExecutionContext) => {
      const { filters, limit } = input.query;

      // Permission check - user needs at least ONE of these permissions
      const permissions = ['view:quicksight_group.finance-new'];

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
        } catch (err) {
          // Continue if one permission check fails
        }
      }

      const permittedCompanyIds = Array.from(allPermittedCompanyIds);
      const requestedCompanyIds = filters.company_id;
      const allowedCompanyIds = requestedCompanyIds.filter((id) => permittedCompanyIds.includes(id));

      if (allowedCompanyIds.length === 0) {
        return {
          items: [],
          meta: {
            error: 'No permitted companies or access denied. Requires view:quicksight_group.inventory_management_new OR view:quicksight_group.finance-new permission',
            row_count: 0,
            limit: limit ?? DEFAULT_LIMIT,
          },
        };
      }

      const effectiveLimit = limit ?? DEFAULT_LIMIT;
      const offset = input.query.offset ?? 0;
      const issue = filters.issue ?? 'missing_cost';

      const templateData: Record<string, string | number> = {
        // Only companies the user is permitted to see.
        company_id_list: allowedCompanyIds.join(', '),
        limit: effectiveLimit,
        offset,
        issue_filter: issueFilter(issue),
        sku_filter: filters.sku?.length ? `ft.sku IN (${sqlList(filters.sku)})` : '1=1',
        inventory_filter: filters.inventory_id?.length ? `ft.inventory_id IN (${filters.inventory_id.join(', ')})` : '1=1',
        marketplace_filter: filters.marketplace?.length ? `ft.marketplace IN (${sqlList(filters.marketplace)})` : '1=1',
        country_filter: filters.country?.length ? `ft.market_country_code IN (${sqlList(filters.country)})` : '1=1',
        revenue_abcd_class_filter: filters.revenue_abcd_class?.length
          ? `upper(ft.revenue_abcd_class) IN (${sqlList(filters.revenue_abcd_class)})`
          : '1=1',
        pareto_abc_class_filter: filters.pareto_abc_class?.length
          ? `upper(ft.pareto_abc_class) IN (${sqlList(filters.pareto_abc_class)})`
          : '1=1',
        document_type_filter: filters.document_type?.length ? `ft.document_type IN (${sqlList(filters.document_type)})` : '1=1',
        warehouse_filter: filters.warehouse?.length
          ? `(ft.origin_warehouse IN (${sqlList(filters.warehouse)}) OR ft.destination_warehouse IN (${sqlList(filters.warehouse)}))`
          : '1=1',
        // Dates are validated as YYYY-MM-DD by the input schema. Default: last 30 days.
        start_date: filters.start_date ? `DATE '${filters.start_date}'` : "CURRENT_DATE - INTERVAL '30' DAY",
        end_date: filters.end_date ? `DATE '${filters.end_date}'` : 'CURRENT_DATE',
      };

      // Load and render SQL template
      const sqlTemplatePath = path.join(__dirname, 'query.sql');
      const sqlTemplate = await loadTextFile(sqlTemplatePath);
      const query = renderSqlTemplate(sqlTemplate, templateData);

      // Execute query
      const athenaResult = await runAthenaQuery({
        query,
        database: config.athena.database,
        workGroup: config.athena.workgroup,
        outputLocation: config.athena.outputLocation,
        maxRows: effectiveLimit,
      });

      const rawRows = (athenaResult.rows ?? []) as Array<Record<string, unknown>>;
      const first = rawRows[0];
      const totals = first
        ? Object.fromEntries(TOTAL_COLUMNS.map((k) => [k.replace(/^total_/, ''), toNumber(first[k])]))
        : { rows: 0, units_missing_cost: 0, units_unestimated: 0, estimated_missing_cost: 0, carried_cost: 0 };
      const items = rawRows.map((row) => {
        const copy = { ...row };
        for (const k of TOTAL_COLUMNS) delete copy[k];
        return copy;
      });
      const totalRows = toNumber(totals.rows);

      return {
        items,
        meta: {
          query: {
            filters: { ...filters, issue, company_id: allowedCompanyIds },
            limit: effectiveLimit,
            offset,
          },
          // Totals cover ALL matching rows, not just this page (null when offset is past the end).
          totals: first ? totals : (offset > 0 ? null : totals),
          row_count: items.length,
          limit: effectiveLimit,
          offset,
          has_more: totalRows !== null ? offset + items.length < totalRows : false,
          next_offset: totalRows !== null && offset + items.length < totalRows ? offset + items.length : null,
        },
      };
    },
  });
}
