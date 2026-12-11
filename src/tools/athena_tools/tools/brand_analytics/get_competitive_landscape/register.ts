import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { neonPanelRequest } from '../../../../../clients/neonpanel-api';
import type { ToolRegistry, ToolSpecJson } from '../../../../types';
import { loadTextFile } from '../../../runtime/load-assets';
import { renderSqlTemplate } from '../../../runtime/render-sql';
import { applySelectFields } from '../select-fields';
import { allowListedSql } from '../_clickhouse';
import {
  athenaBigintArray,
  athenaNullableDateExpr,
  athenaVarcharArray,
  executeBrandAnalyticsLakehouseQuery,
  intentTermsFilterClauseSql,
  searchTermsSourceScopeSql,
  termIntentsCteSql,
} from '../_lakehouse';

type CompaniesWithPermissionResponse = {
  companies?: Array<{
    company_id?: number;
    companyId?: number;
    id?: number;
    uuid?: string;
    name?: string;
    short_name?: string;
  }>;
};

type Periodicity = 'week' | 'month' | 'quarter';

/**
 * Period unit for date_trunc / date_add, picked from an allow-list, never interpolated as a value.
 * date_trunc('week', ...) starts weeks on Monday.
 */
function periodUnitSql(periodicity: Periodicity): string {
  return allowListedSql<Periodicity>(
    periodicity,
    { week: "'week'", month: "'month'", quarter: "'quarter'" },
    'week',
  );
}

type TopProduct = {
  position?: unknown;
  asin?: unknown;
  title?: unknown;
  brand?: unknown;
  is_mine?: unknown;
  click_share?: unknown;
  click_share_trend?: unknown;
  conversion_share?: unknown;
  conversion_share_trend?: unknown;
  position_change?: unknown;
};

const TOP_PRODUCT_KEYS = [
  'position',
  'asin',
  'title',
  'brand',
  'is_mine',
  'click_share',
  'click_share_trend',
  'conversion_share',
  'conversion_share_trend',
  'position_change',
] as const;

/**
 * The query returns top_3_products as a JSON array and the weak-leader / share-gap values as cl_*
 * columns; the tool contract carries all three as JSON strings with fixed key order.
 */
function toContractRow(row: Record<string, unknown>): Record<string, unknown> {
  const {
    top_3_products: products,
    cl_is_weak_leader,
    cl_leader_conversion_share,
    cl_displacement_opportunity_score,
    cl_recommended_action,
    cl_click_share_to_leader,
    cl_conversion_share_to_leader,
    ...rest
  } = row;
  const list = Array.isArray(products) ? (products as Array<TopProduct | unknown[]>) : [];
  const top3 = list.map((p) =>
    Object.fromEntries(
      TOP_PRODUCT_KEYS.map((key, i) => [key, (Array.isArray(p) ? p[i] : (p as TopProduct)[key]) ?? null]),
    ),
  );
  return {
    search_term: rest.search_term,
    search_frequency_rank: rest.search_frequency_rank,
    period_start: rest.period_start,
    period_end: rest.period_end,
    top_3_products: JSON.stringify(top3),
    my_position: rest.my_position,
    weak_leader_analysis: JSON.stringify({
      is_weak_leader: cl_is_weak_leader === true,
      leader_conversion_share: cl_leader_conversion_share,
      displacement_opportunity_score: cl_displacement_opportunity_score,
      recommended_action: cl_recommended_action,
    }),
    share_gaps: JSON.stringify({
      click_share_to_leader: cl_click_share_to_leader ?? null,
      conversion_share_to_leader: cl_conversion_share_to_leader ?? null,
      estimated_clicks_if_leader: null,
    }),
    ...rest,
  };
}

const querySchema = z
  .object({
    filters: z
      .object({
        company_ids: z.array(z.coerce.number().int().min(1)).min(1),
        search_terms: z.array(z.string()).min(1).max(100).optional(),
        intent_ids: z.array(z.string().min(1).max(64)).optional(),
        competitor_asins: z.array(z.string()).optional(),
        my_asins: z.array(z.string()).optional(),
        marketplaces: z.array(z.string()).optional(),
      })
      .strict(),
    aggregation: z
      .object({
        time: z
          .object({
            periodicity: z.enum(['week', 'month', 'quarter']).default('week').optional(),
            start_date: z.string().optional(),
            end_date: z.string().optional(),
            periods_back: z.coerce.number().int().min(1).max(26).default(4).optional(),
          })
          .optional(),
        group_by: z.array(z.enum(['intent', 'marketplace', 'search_term'])).max(3).optional(),
      })
      .optional(),
    sort: z
      .object({
        field: z.string().optional(),
        direction: z.enum(['asc', 'desc']).optional(),
      })
      .optional(),
    select_fields: z.array(z.string()).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(100).optional(),
  })
  .strict();

type QueryInput = z.infer<typeof querySchema>;

const toolSpecificSchema = z
  .object({
    weak_leader_detection: z
      .object({
        max_leader_conversion_share: z.coerce.number().min(0).max(1).optional(),
        min_search_volume_rank: z.coerce.number().int().min(1).optional(),
        require_my_presence: z.boolean().optional(),
      })
      .optional(),
  })
  .strict();

type ToolSpecific = z.infer<typeof toolSpecificSchema>;

const inputSchema = z
  .object({
    query: querySchema,
    tool_specific: toolSpecificSchema.optional(),
  })
  .strict();

// An unfiltered grouped call would roll up every search term of every scoped marketplace;
// see grouped_rank_cap_sql below.
const UNNARROWED_GROUPED_RANK_CAP = 100_000;

export function registerBrandAnalyticsGetCompetitiveLandscapeTool(registry: ToolRegistry) {
  const toolJsonPath = path.join(__dirname, 'tool.json');
  const sqlPath = path.join(__dirname, 'query.sql');
  const sqlGroupedPath = path.join(__dirname, 'query_grouped.sql');

  let specJson: ToolSpecJson | undefined;
  try {
    if (fs.existsSync(toolJsonPath)) {
      specJson = JSON.parse(fs.readFileSync(toolJsonPath, 'utf8')) as ToolSpecJson;
    }
  } catch {
    specJson = undefined;
  }

  registry.register({
    name: 'brand_analytics_get_competitive_landscape',
    description:
      'Top 3 clicked products for search terms from Brand Analytics, with weak leader detection and share gaps.',
    isConsequential: false,
    inputSchema,
    outputSchema: specJson?.outputSchema ?? { type: 'object', additionalProperties: true },
    specJson,
    execute: async (args, context) => {
      const parsed = inputSchema.parse(args);
      const query = parsed.query as QueryInput;
      const toolSpecific = parsed.tool_specific as ToolSpecific | undefined;

      // Permission check – user needs at least ONE of these permissions
      const permissions = [
        'view:quicksight_group.sales_and_marketing_new',
        'view:quicksight_group.marketing',
      ];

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
          // Continue if one permission check fails
        }
      }

      const permittedCompanyIds = Array.from(allPermittedCompanyIds);

      const requestedCompanyIds = query.filters.company_ids ?? [];
      const allowedCompanyIds = requestedCompanyIds.filter((id) => permittedCompanyIds.includes(id));

      if (permittedCompanyIds.length === 0 || allowedCompanyIds.length === 0) {
        return { items: [] };
      }

      const marketplaces = (query.filters.marketplaces ?? []).map((m) => m.trim()).filter(Boolean);
      const searchTerms = (query.filters.search_terms ?? []).map((t) => t.trim()).filter(Boolean);
      const intentIds = (query.filters.intent_ids ?? []).map((t) => t.trim()).filter(Boolean);
      const competitorAsins = (query.filters.competitor_asins ?? []).map((a) => a.trim()).filter(Boolean);
      const myAsins = (query.filters.my_asins ?? []).map((a) => a.trim()).filter(Boolean);

      const time = query.aggregation?.time;
      const periodicity: Periodicity = time?.periodicity ?? 'week';
      const periodsBack = time?.periods_back ?? 4;
      const selectFields = query.select_fields;

      const weakLeaderMax = toolSpecific?.weak_leader_detection?.max_leader_conversion_share ?? 0.15;
      const weakLeaderMinRank = toolSpecific?.weak_leader_detection?.min_search_volume_rank ?? 50000;
      const weakLeaderRequireMine = toolSpecific?.weak_leader_detection?.require_my_presence ?? false;

      const sharedVars = {
        term_intents_cte_sql: await termIntentsCteSql(allowedCompanyIds),
        period_unit_sql: periodUnitSql(periodicity),
        periods_back: Number(periodsBack),
        start_date_sql: athenaNullableDateExpr(time?.start_date),
        end_date_sql: athenaNullableDateExpr(time?.end_date),
        company_ids_array: athenaBigintArray(allowedCompanyIds),
        search_terms_array: athenaVarcharArray(searchTerms),
        intent_terms_filter_sql: await intentTermsFilterClauseSql(
          allowedCompanyIds,
          intentIds,
          'st.search_term',
        ),
        competitor_asins_array: athenaVarcharArray(competitorAsins),
        my_asins_array: athenaVarcharArray(myAsins),
        marketplaces_array: athenaVarcharArray(marketplaces),
        st_source_scope_sql: searchTermsSourceScopeSql(allowedCompanyIds, athenaVarcharArray(marketplaces), 'src'),
        limit_top_n: Number(query.limit ?? 100),
      };

      // Without a search-term / intent / ASIN filter the scope is every term of every scoped
      // marketplace (14.5M rows for a seller active in US + 5 others); see the term prefilters.
      const unnarrowed =
        searchTerms.length === 0 && intentIds.length === 0 && myAsins.length === 0 && competitorAsins.length === 0;

      // ── Grouped aggregation path ──────────────────────────────────────────
      const groupByDims = query.aggregation?.group_by ?? [];
      const isGrouped = groupByDims.length > 0;
      if (isGrouped) {
        const dimMap: Record<string, { select: string; group: string }> = {
          intent: {
            select: 'e.primary_intent_id AS intent_id, e.primary_intent_label AS intent_label',
            group: 'e.primary_intent_id, e.primary_intent_label',
          },
          marketplace: { select: 'e.marketplace AS marketplace', group: 'e.marketplace' },
          search_term: { select: 'e.search_term AS search_term', group: 'e.search_term' },
        };
        const selects: string[] = [];
        const groups: string[] = [];
        for (const dim of groupByDims) {
          const m = dimMap[dim];
          if (!m) throw new Error(`Unsupported group_by dimension: ${dim}`);
          selects.push(m.select);
          groups.push(m.group);
        }

        const groupedTemplate = await loadTextFile(sqlGroupedPath);
        const renderedGrouped = renderSqlTemplate(groupedTemplate, {
          ...sharedVars,
          group_by_select_clause: selects.join(',\n        '),
          group_by_clause: groups.join(', '),
          // Unnarrowed rollups over every term took ~150s; cap the universe to the most searched
          // terms per marketplace (shares are weighted by 1/(1+SFR), so the tail barely moves
          // them) and disclose it in meta.
          grouped_rank_cap_sql: unnarrowed
            ? `src.search_frequency_rank <= ${UNNARROWED_GROUPED_RANK_CAP}`
            : 'TRUE',
        });

        const groupedResult = await executeBrandAnalyticsLakehouseQuery(renderedGrouped);
        const aggregations = groupedResult.rows ?? [];
        return {
          items: [],
          aggregations,
          meta: {
            group_by: groupByDims,
            row_count: aggregations.length,
            ...(unnarrowed
              ? {
                  term_universe: `top ${UNNARROWED_GROUPED_RANK_CAP} search terms per marketplace by search_frequency_rank (no search_terms, intent_ids or ASIN filter given)`,
                }
              : {}),
          },
        };
      }

      const template = await loadTextFile(sqlPath);
      const rendered = renderSqlTemplate(template, {
        ...sharedVars,
        weak_leader_max_conversion_share: Number(weakLeaderMax),
        weak_leader_min_search_volume_rank: Number(weakLeaderMinRank),
        weak_leader_require_my_presence: weakLeaderRequireMine ? 1 : 0,
        // Exact shortcut for unnarrowed calls: output is the `limit` terms with the smallest
        // search_frequency_rank (min across marketplaces), and every such term ranks <= limit
        // in at least one marketplace, so only those terms are read. A term's rows in all
        // scoped marketplaces are kept, so its aggregates are unchanged.
        st_term_prefilter_sql: unnarrowed
          ? `src.search_term IN (
              SELECT t.search_term FROM lh_marts.ba_search_terms_current AS t
              WHERE ${searchTermsSourceScopeSql(allowedCompanyIds, athenaVarcharArray(marketplaces), 't')}
                AND t.search_frequency_rank <= ${Number(query.limit ?? 100)}
            )`
          : 'TRUE',
      });

      const result = await executeBrandAnalyticsLakehouseQuery(rendered);

      // --- Seller Central deep-link enrichment ---
      // Amazon does NOT expose Search Query Details data via SP-API.
      // Generate a per-row deep link so the user/AI can open Seller Central
      // and screenshot the richer data (total impressions, total clicks,
      // click rate, price per ASIN, up to 10 competing ASINs).
      const countryCode = (marketplaces[0] ?? 'us').toLowerCase();
      const reportingRange =
        periodicity === 'week' ? 'weekly' : periodicity === 'month' ? 'monthly' : 'quarterly';
      const primaryAsin = myAsins[0] ?? '';

      const enrichedRows = (result.rows ?? []).map(toContractRow).map((row: Record<string, unknown>) => {
        const searchTerm = String(row.search_term ?? '');
        const periodEnd = String(row.period_end ?? '');

        const params = new URLSearchParams({
          'view-id': 'query-detail-asin-view',
          ...(primaryAsin ? { asin: primaryAsin } : {}),
          'search-term-freeform': searchTerm,
          'reporting-range': reportingRange,
          ...(reportingRange === 'weekly' ? { 'weekly-week': periodEnd } : {}),
          ...(reportingRange === 'monthly' ? { 'monthly-month': periodEnd } : {}),
          'country-id': countryCode,
        });

        return {
          ...row,
          seller_central_query_detail_url: `https://sellercentral.amazon.com/brand-analytics/dashboard/query-detail?${params.toString()}`,
          data_enrichment_hint:
            'Amazon does not provide Search Query Details via API. Visit the Seller Central URL to see: total impressions, total clicks, click rate, price (median) per ASIN, and up to 10 competing ASINs (vs only top 3 from API). Take a screenshot and share it for deeper competitive analysis.',
        };
      });

      return applySelectFields(enrichedRows, selectFields);
    },
  });
}
