import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { neonPanelRequest } from '../../../../../clients/neonpanel-api';
import type { ToolExecutionContext, ToolRegistry, ToolSpecJson } from '../../../../types';
import { loadTextFile } from '../../../runtime/load-assets';
import { renderSqlTemplate } from '../../../runtime/render-sql';
import { resolveMarketplaceIds } from '../_clickhouse';
import { athenaStringLiteral, athenaVarcharArray, termIntentsCteSql } from '../_lakehouse';
import { runLakehouseQuery } from '../../supply_chain/lakehouse';
import {
  EMPTY_PPC_ROWS_SQL,
  extractMatchStats,
  fetchPpcExactTargets,
  ppcHeaderFields,
  ppcRowsRelationSql,
  type PpcFetchResult,
} from './ppc';
import { loadGrowthMachineStateSql } from './state';

type CompaniesWithPermissionResponse = {
  companies?: Array<{ company_id?: number; companyId?: number; id?: number }>;
};

function athenaDateLiteral(value: string): string {
  return `DATE ${athenaStringLiteral(value)}`;
}

/**
 * Runs the diagnosis query with the PPC leg embedded, concurrently with the stand-alone PPC fetch
 * that feeds the header. If the PPC fetch failed, the PPC signals must read as "not evaluated", so
 * the query is (re)run with an empty PPC relation.
 */
async function runWithPpc(
  render: (ppcRowsSql: string) => string,
  ppcParams: { companyId: number; marketplaceId: string; periodStart: string; periodEnd: string },
  maxRows: number,
): Promise<{ ppc: PpcFetchResult; rows: Array<Record<string, unknown>> }> {
  // runLakehouseQuery directly: the result can hold up to `limit` (2000) rows, above the default cap.
  const run = (sql: string) => runLakehouseQuery(sql, maxRows);
  const embedded = ppcRowsRelationSql(ppcParams)
    .then((ppcSql) => run(render(ppcSql)))
    .then(
      (result) => ({ ok: true as const, rows: result.rows }),
      (error: unknown) => ({ ok: false as const, error }),
    );
  const [ppc, main] = await Promise.all([fetchPpcExactTargets(ppcParams), embedded]);
  if (ppc.status === 'error') {
    const fallback = await run(render(EMPTY_PPC_ROWS_SQL));
    return { ppc, rows: fallback.rows };
  }
  if (!main.ok) throw main.error;
  return { ppc, rows: main.rows };
}

/**
 * screenshot_competitors is a JSON string in the uploads state table (the old Athena source held
 * a real array<row<...>>). Parse it back so the tool's output contract keeps
 * exposing an array rather than leaking the storage encoding to the caller.
 */
function parseScreenshotCompetitors(row: Record<string, unknown>): Record<string, unknown> {
  const raw = row.screenshot_competitors;
  if (typeof raw !== 'string' || raw.length === 0) {
    return { ...row, screenshot_competitors: null };
  }
  try {
    return { ...row, screenshot_competitors: JSON.parse(raw) };
  } catch {
    return { ...row, screenshot_competitors: null };
  }
}

const inputSchema = z
  .object({
    company_id: z.coerce.number().int().min(1),
    marketplace: z.string().min(1).max(20).default('us').optional(),
    period_start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    period_end: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    grain: z
      .enum(['child_asin', 'parent_asin', 'product_family', 'brand'])
      .default('child_asin')
      .optional(),
    entity_ids: z.array(z.string().min(1).max(200)).default([]).optional(),
    keywords: z.array(z.string().min(1).max(200)).default([]).optional(),
    intent_ids: z.array(z.string().min(1).max(64)).default([]).optional(),
    use_tracked_search_terms: z.boolean().default(true).optional(),
    use_competitor_registry: z.boolean().default(true).optional(),
    focus: z
      .enum(['growth_machine', 'cart_leak', 'cannibalization', 'weak_leader', 'defend', 'generic'])
      .default('growth_machine')
      .optional(),
    limit: z.coerce.number().int().min(1).max(2000).default(200).optional(),
    group_by: z
      .array(z.enum(['intent', 'prescription', 'product_family', 'brand', 'parent_asin']))
      .max(3)
      .optional(),
  })
  .strict();

async function isAuthorizedForCompany(companyId: number, context: ToolExecutionContext): Promise<boolean> {
  const permissions = [
    'view:quicksight_group.sales_and_marketing_new',
    'view:quicksight_group.marketing',
  ];
  for (const permission of permissions) {
    try {
      const resp = await neonPanelRequest<CompaniesWithPermissionResponse>({
        token: context.userToken,
        path: `/api/v1/permissions/${encodeURIComponent(permission)}/companies`,
      });
      const ids = (resp.companies ?? [])
        .map((c) => c.company_id ?? c.companyId ?? c.id)
        .filter((id): id is number => typeof id === 'number' && Number.isFinite(id) && id > 0);
      if (ids.includes(companyId)) return true;
    } catch {
      // continue
    }
  }
  return false;
}

export function registerBrandAnalyticsGrowthMachineDiagnosisTool(registry: ToolRegistry) {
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
    name: specJson?.name ?? 'brand_analytics_growth_machine_diagnosis',
    description:
      specJson?.description ?? 'Fuses SQP + SCP + PPC and emits one locked prescription per (keyword × ASIN).',
    isConsequential: false,
    inputSchema,
    outputSchema: specJson?.outputSchema ?? { type: 'object', additionalProperties: true },
    specJson,
    execute: async (args, context) => {
      const parsed = inputSchema.parse(args);
      const companyId = parsed.company_id;
      const marketplace = parsed.marketplace ?? 'us';
      const grain = parsed.grain ?? 'child_asin';
      const focus = parsed.focus ?? 'growth_machine';
      const entityIds = parsed.entity_ids ?? [];
      const keywords = parsed.keywords ?? [];
      const useTracked = parsed.use_tracked_search_terms !== false;
      const useCompetitors = parsed.use_competitor_registry !== false;
      const limitTopN = parsed.limit ?? 200;

      const authorized = await isAuthorizedForCompany(companyId, context);
      if (!authorized) {
        return {
          header: {
            company_id: companyId,
            marketplace,
            period_start: parsed.period_start,
            period_end: parsed.period_end,
            grain,
            focus,
            rows_returned: 0,
            keywords_in_scope: 0,
            normalization_match_rate: null,
            use_tracked_search_terms: useTracked,
            use_competitor_registry: useCompetitors,
            error: 'Not authorized for this company.',
          },
          items: [],
        };
      }

      if (parsed.period_start > parsed.period_end) {
        return {
          header: {
            company_id: companyId,
            marketplace,
            period_start: parsed.period_start,
            period_end: parsed.period_end,
            grain,
            focus,
            rows_returned: 0,
            keywords_in_scope: 0,
            normalization_match_rate: null,
            use_tracked_search_terms: useTracked,
            use_competitor_registry: useCompetitors,
            error: 'period_start must be <= period_end.',
          },
          items: [],
        };
      }

      const marketplaceIds = await resolveMarketplaceIds([marketplace]);
      const marketplaceId = marketplaceIds.get(marketplace.trim().toLowerCase());
      if (!marketplaceId) {
        return {
          header: {
            company_id: companyId,
            marketplace,
            period_start: parsed.period_start,
            period_end: parsed.period_end,
            grain,
            focus,
            rows_returned: 0,
            keywords_in_scope: 0,
            normalization_match_rate: null,
            use_tracked_search_terms: useTracked,
            use_competitor_registry: useCompetitors,
            error: `Unknown marketplace: ${marketplace}.`,
          },
          items: [],
        };
      }

      const intentIds = (parsed.intent_ids ?? []).map((s) => s.trim()).filter(Boolean);
      const ppcParams = {
        companyId,
        marketplaceId,
        periodStart: parsed.period_start,
        periodEnd: parsed.period_end,
      };
      const stateSql = await loadGrowthMachineStateSql({
        ...ppcParams,
        keywords,
        intentIds,
        useTracked,
        useCompetitors,
      });

      const sharedTokens = {
        ...stateSql,
        company_id: companyId,
        marketplace_id_literal: athenaStringLiteral(marketplaceId),
        marketplace_code_upper_literal: athenaStringLiteral(marketplace.trim().toUpperCase()),
        period_start_literal: athenaDateLiteral(parsed.period_start),
        period_end_literal: athenaDateLiteral(parsed.period_end),
        grain_literal: athenaStringLiteral(grain),
        focus_literal: athenaStringLiteral(focus),
        entity_ids_array_sql: athenaVarcharArray(entityIds),
        keywords_array_sql: athenaVarcharArray(keywords),
        limit_top_n: limitTopN,
      };

      // ── Grouped aggregation path ──────────────────────────────────────────
      const groupByDims = parsed.group_by ?? [];
      if (groupByDims.length > 0) {
        const dimMap: Record<string, { select: string; group: string; order: string }> = {
          intent:         { select: 'e.intent_id AS intent_id, e.intent_label AS intent_label',      group: 'e.intent_id, e.intent_label',                 order: 'intent_id, intent_label' },
          prescription:   { select: 'e.prescription AS prescription',                                group: 'e.prescription',                              order: 'prescription' },
          product_family: { select: "coalesce(e.product_family, '__UNKNOWN__') AS product_family",   group: "coalesce(e.product_family, '__UNKNOWN__')",   order: 'product_family' },
          brand:          { select: "coalesce(e.brand, '__UNKNOWN__') AS brand",                     group: "coalesce(e.brand, '__UNKNOWN__')",            order: 'brand' },
          parent_asin:    { select: 'e.parent_asin AS parent_asin',                                  group: 'e.parent_asin',                               order: 'parent_asin' },
        };
        const selects: string[] = [];
        const groups: string[] = [];
        const orders: string[] = [];
        for (const dim of groupByDims) {
          const m = dimMap[dim];
          if (!m) throw new Error(`Unsupported group_by dimension: ${dim}`);
          selects.push(m.select);
          groups.push(m.group);
          orders.push(m.order);
        }

        const sqlGroupedPath = path.join(__dirname, 'query_grouped.sql');
        const groupedTemplate = await loadTextFile(sqlGroupedPath);
        const groupedTokens = {
          ...sharedTokens,
          term_intents_cte_sql: await termIntentsCteSql([companyId]),
          group_by_select_clause: selects.join(',\n        '),
          group_by_clause: groups.join(', '),
          group_by_order_clause: orders.join(', '),
        };
        const { ppc, rows: groupedRows } = await runWithPpc(
          (ppcRowsSql) => renderSqlTemplate(groupedTemplate, { ...groupedTokens, ppc_rows_sql: ppcRowsSql }),
          ppcParams,
          limitTopN,
        );

        const groupedStats = extractMatchStats(groupedRows);
        const aggregations = groupedStats.rows;
        return {
          header: {
            company_id: companyId,
            marketplace,
            period_start: parsed.period_start,
            period_end: parsed.period_end,
            grain,
            focus,
            rows_returned: aggregations.length,
            keywords_in_scope: null,
            use_tracked_search_terms: useTracked,
            use_competitor_registry: useCompetitors,
            group_by: groupByDims,
            ...ppcHeaderFields(ppc, groupedStats),
          },
          items: [],
          aggregations,
        };
      }

      const template = await loadTextFile(sqlPath);
      const { ppc, rows } = await runWithPpc(
        (ppcRowsSql) => renderSqlTemplate(template, { ...sharedTokens, ppc_rows_sql: ppcRowsSql }),
        ppcParams,
        limitTopN,
      );

      const stats = extractMatchStats(rows);
      const items = stats.rows.map((row) => parseScreenshotCompetitors(row));
      const keywordsInScope = new Set<string>();
      let ppcAttributedRows = 0;
      for (const it of items) {
        const k = it.keyword_normalized;
        if (typeof k === 'string') keywordsInScope.add(k);
        if (it.ppc_evaluated === true || it.ppc_evaluated === 1) ppcAttributedRows += 1;
      }

      return {
        header: {
          company_id: companyId,
          marketplace,
          period_start: parsed.period_start,
          period_end: parsed.period_end,
          grain,
          focus,
          rows_returned: items.length,
          keywords_in_scope: keywordsInScope.size,
          use_tracked_search_terms: useTracked,
          use_competitor_registry: useCompetitors,
          // Rows on this page that have an SP EXACT target (ppc_evaluated = true). Other rows
          // carry NULL ppc_* and NULL PPC signals: "not evaluated", never "zero spend".
          ppc_attributed_rows: ppcAttributedRows,
          ...ppcHeaderFields(ppc, stats),
        },
        items,
      };
    },
  });
}
