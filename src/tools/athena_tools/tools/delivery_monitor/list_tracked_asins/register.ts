import { z } from 'zod';
import type { ToolRegistry } from '../../../../types';
import {
  MARKETPLACE_COUNTRY_JOIN,
  allowedCompanyIds,
  asinSchema,
  companyIdsSql,
  inList,
  notAuthorized,
  query,
  sqlStringLiteral,
} from '../_common';

export const inputSchema = z
  .object({
    company_ids: z.array(z.coerce.number().int().min(1)).min(1),
    asin: z.array(asinSchema).max(1000).optional(),
    parent_asin: z.array(z.string().min(1).max(20)).optional(),
    brand: z.array(z.string().min(1).max(200)).optional(),
    product_family: z.array(z.string().min(1).max(200)).optional(),
    tags: z.array(z.string().min(1).max(100)).optional().describe('Rows carrying ANY of these tags.'),
    priority: z.array(z.number().int().min(1).max(5)).optional(),
    include_inactive: z.boolean().default(false).optional(),
    limit: z.coerce.number().int().min(1).max(1000).default(500).optional(),
    offset: z.coerce.number().int().min(0).default(0).optional(),
  })
  .strict();

export function buildListTrackedAsinsSql(parsed: z.infer<typeof inputSchema>, companyIds: number[]): string {
  const ids = companyIdsSql(companyIds);
  const tags = parsed.tags?.length
    ? `hasAny(t.tags, [${parsed.tags.map(sqlStringLiteral).join(', ')}])`
    : '1';
  return `-- delivery_monitor_list_tracked_asins
SELECT
  t.company_id AS company_id,
  ifNull(nullIf(mk.country_code, ''), t.marketplace_id) AS marketplace,
  t.marketplace_id AS marketplace_id,
  t.asin AS asin,
  t.parent_asin AS parent_asin,
  t.product_family AS product_family,
  t.brand AS brand,
  nullIf(t.priority, 0) AS priority,
  t.expected_seller AS expected_seller,
  t.region_codes AS region_codes,
  t.tags AS tags,
  t.notes AS notes,
  t.is_active AS is_active,
  t.created_at AS created_at,
  t.updated_at AS updated_at,
  t.updated_by AS updated_by,
  t.reason AS reason,
  h.last_captured_at AS last_captured_at,
  h.last_capture_date AS last_capture_date,
  h.overall_signal AS overall_signal,
  h.severity_score AS severity_score
FROM analytics.dm_tracked_asins AS t FINAL
${MARKETPLACE_COUNTRY_JOIN}
LEFT JOIN (
  SELECT
    company_id,
    marketplace_id,
    asin,
    max(capture_date) AS last_capture_date,
    argMax(last_captured_at, capture_date) AS last_captured_at,
    argMax(overall_signal, capture_date) AS overall_signal,
    argMax(severity_score, capture_date) AS severity_score
  FROM etl.dm_asin_daily_rollup
  WHERE company_id IN (${ids}) AND capture_date >= today() - 14
  GROUP BY company_id, marketplace_id, asin
) AS h
  ON h.company_id = t.company_id AND h.marketplace_id = t.marketplace_id AND h.asin = t.asin
WHERE t.company_id IN (${ids})
  AND (${parsed.include_inactive ? '1' : 't.is_active = 1'})
  AND (${inList('t.asin', parsed.asin)})
  AND (${inList('t.parent_asin', parsed.parent_asin)})
  AND (${inList('t.brand', parsed.brand)})
  AND (${inList('t.product_family', parsed.product_family)})
  AND (${inList('t.priority', parsed.priority)})
  AND (${tags})
ORDER BY t.company_id, t.priority = 0, t.priority, t.asin
LIMIT ${parsed.limit ?? 500} OFFSET ${parsed.offset ?? 0}`;
}

export function registerDeliveryMonitorListTrackedAsinsTool(registry: ToolRegistry) {
  registry.register({
    name: 'delivery_monitor_list_tracked_asins',
    description:
      'Lists the ASINs a company tracks in the Amazon Delivery Monitor, with filters (asin, parent, brand, family, tags, priority). ' +
      'Each row also carries last_captured_at and the latest overall_signal (worst region: green/yellow/red/grey), so the list and its health can be reviewed together. ' +
      'Use delivery_monitor_write_tracked_asins to add, update or deactivate entries.',
    isConsequential: false,
    inputSchema,
    outputSchema: { type: 'object', additionalProperties: true },
    execute: async (args, context) => {
      const parsed = inputSchema.parse(args);
      const companyIds = await allowedCompanyIds(parsed.company_ids, context);
      if (companyIds.length === 0) return notAuthorized({ items: [] });
      const items = await query(buildListTrackedAsinsSql(parsed, companyIds));
      return { items, count: items.length, limit: parsed.limit ?? 500, offset: parsed.offset ?? 0 };
    },
  });
}
