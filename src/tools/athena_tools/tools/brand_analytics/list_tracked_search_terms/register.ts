import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { ToolRegistry, ToolSpecJson } from '../../../../types';
import { loadTextFile } from '../../../runtime/load-assets';
import { renderSqlTemplate } from '../../../runtime/render-sql';
import { executeBrandAnalyticsLakehouseQuery, intentTermsFilterClauseSql, termIntentsCteSql } from '../_lakehouse';
import { athenaInClause, companyIdsInSql, latestStateSql, marketplaceTokenFilterSql } from '../_state';

const inputSchema = z
  .object({
    company_ids: z.array(z.coerce.number().int().min(1)).min(1),
    marketplaces: z.array(z.string().min(1).max(10)).optional(),
    asin: z.array(z.string().min(1).max(20)).optional(),
    parent_asin: z.array(z.string().min(1).max(20)).optional(),
    product_family: z.array(z.string().min(1).max(200)).optional(),
    keywords: z.array(z.string().min(1).max(200)).optional(),
    intent: z.array(z.enum(['defend', 'attack', 'evaluate', 'branded'])).optional(),
    intent_ids: z.array(z.string().min(1).max(64)).optional(),
    include_inactive: z.boolean().default(false).optional(),
    limit: z.coerce.number().int().min(1).max(1000).default(500).optional(),
  })
  .strict();

export function registerBrandAnalyticsListTrackedSearchTermsTool(registry: ToolRegistry) {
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
    name: specJson?.name ?? 'brand_analytics_list_tracked_search_terms',
    description:
      specJson?.description ??
      "Lists the company's tracked search terms (keyword cores).",
    isConsequential: false,
    inputSchema,
    outputSchema: specJson?.outputSchema ?? { type: 'object', additionalProperties: true },
    specJson,
    execute: async (args) => {
      const parsed = inputSchema.parse(args);

      const limitTopN = parsed.limit ?? 500;

      const template = await loadTextFile(sqlPath);
      const rendered = renderSqlTemplate(template, {
        term_intents_cte_sql: termIntentsCteSql(parsed.company_ids),
        tracked_source_sql: latestStateSql('ba_tracked_search_terms', {
          where: companyIdsInSql('company_id', parsed.company_ids),
          activeOnly: false,
        }),
        marketplace_filter_sql: marketplaceTokenFilterSql(parsed.marketplaces, 'r.marketplace_id', 'mk'),
        asin_filter_sql: athenaInClause(parsed.asin, 'r.asin'),
        parent_asin_filter_sql: athenaInClause(parsed.parent_asin, 'r.parent_asin'),
        product_family_filter_sql: athenaInClause(parsed.product_family, 'r.product_family'),
        keyword_filter_sql: athenaInClause(parsed.keywords, 'r.keyword', true),
        intent_filter_sql: athenaInClause(parsed.intent, 'r.intent'),
        intent_terms_filter_sql: intentTermsFilterClauseSql(
          parsed.company_ids,
          parsed.intent_ids,
          'r.keyword',
        ),
        active_filter_sql: parsed.include_inactive ? 'TRUE' : 'r.is_active',
        limit_top_n: limitTopN,
      });

      const result = await executeBrandAnalyticsLakehouseQuery(rendered);

      return { items: result.rows ?? [] };
    },
  });
}
