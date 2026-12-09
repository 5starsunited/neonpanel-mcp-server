import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import type { ToolExecutionContext, ToolRegistry } from '../../../../types';
import { loadTextFile } from '../../../runtime/load-assets';
import { runClickHouseQuery } from '../../../../../clients/clickhouse';

const inputSchema = z.object({
  company_id: z.array(z.number().int()).min(1),
  search: z.string().optional(),
  project_name: z.string().optional(),
  project_ref_number: z.string().optional(),
  project_key: z.string().optional(),
  include_legacy_invoices: z.boolean().optional(),
}).refine(
  (data) => data.search || data.project_name || data.project_ref_number || data.project_key,
  {
    message: 'At least one search parameter (search, project_name, project_ref_number, or project_key) must be provided',
  }
);

type Input = z.infer<typeof inputSchema>;

// ClickHouse query parameters (sent as param_* URL settings), so user input is never spliced
// into the SQL text. Empty string means "filter not used".
export function buildQueryParams(input: Input): Record<string, string> {
  return {
    param_company_ids: `[${input.company_id.join(',')}]`,
    param_search: input.search ?? '',
    param_project_name: input.search ? '' : input.project_name ?? '',
    param_project_ref_number: input.search ? '' : input.project_ref_number ?? '',
    param_project_key: input.search ? '' : input.project_key ?? '',
    param_include_legacy_invoices: input.include_legacy_invoices ? '1' : '0',
  };
}

// np_doc_type (etl.project_list) -> the MCP tool that reads that document through the API.
const GET_TOOL_BY_DOC_TYPE: Record<string, { tool: string; id_param: string }> = {
  inventoryOrder: { tool: 'project_management_get_inventory_order', id_param: 'inventory_order_id' },
  assemblyOrder: { tool: 'project_management_get_assembly_order', id_param: 'assembly_order_id' },
  bill: { tool: 'project_management_get_bill', id_param: 'bill_id' },
  shipment: { tool: 'project_management_get_shipment', id_param: 'shipment_id' },
  adjustment: { tool: 'project_management_get_adjustment', id_param: 'adjustment_id' },
  invoice: { tool: 'project_management_get_invoice', id_param: 'invoice_id' },
};

/** Adds get_tool: { tool, arguments } so agents can open the document via the API (null for legacy V1 invoices). */
export function withGetTool(row: Record<string, unknown>): Record<string, unknown> {
  const target = GET_TOOL_BY_DOC_TYPE[String(row.np_doc_type ?? '')];
  const id = row.np_doc_id === null || row.np_doc_id === undefined ? NaN : Number(row.np_doc_id);
  const companyId = Number(row.company_id);
  return {
    ...row,
    get_tool: target && Number.isFinite(id)
      ? { tool: target.tool, arguments: { company_id: companyId, [target.id_param]: id } }
      : null,
  };
}

export function registerSearchNeonpanelProjectUrl(registry: ToolRegistry) {
  const toolJsonPath = path.join(__dirname, 'tool.json');
  const sqlPath = path.join(__dirname, 'query.sql');

  let specJson: any;
  try {
    if (fs.existsSync(toolJsonPath)) {
      specJson = JSON.parse(fs.readFileSync(toolJsonPath, 'utf-8'));
    }
  } catch {
    specJson = undefined;
  }

  registry.register({
    name: 'search_neonpanel_project_url',
    description: 'Search for NeonPanel documents by name, reference number, or project key',
    inputSchema,
    outputSchema: { type: 'object', additionalProperties: true },
    specJson,
    execute: async (args, _context: ToolExecutionContext) => {
      const input = inputSchema.parse(args);
      const query = await loadTextFile(sqlPath);

      const result = await runClickHouseQuery({
        query,
        timeoutMs: 30_000,
        settings: buildQueryParams(input),
      });

      return {
        items: (result.rows || []).map((row) => withGetTool(row as Record<string, unknown>)),
        meta: {
          query: input,
          row_count: result.rows?.length || 0,
        },
      };
    },
  });
}
