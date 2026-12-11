import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { runClickHouseQuery } from '../../../../../clients/clickhouse';
import { neonPanelRequest } from '../../../../../clients/neonpanel-api';
import { isAppError } from '../../../../../lib/errors';
import type { ToolExecutionContext, ToolRegistry, ToolSpecJson } from '../../../../types';
import { resolveCompanyUuid } from '../../supply_chain/planning-rest';
import { upsertForecastRows, type ForecastRow } from './forecast-api';

type CompaniesWithPermissionResponse = {
  companies?: Array<{ company_id?: number; companyId?: number; id?: number }>;
};

type ResolvedItem = {
  inventoryId: number;
  sku: string;
  marketplace: string;
  amazonMarketplaceId: string;
  countryCode: string;
};

function sqlStringLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function sqlUInt64Array(values: number[]): string {
  return `[${values.map((value) => `toUInt64(${Math.trunc(value)})`).join(', ')}]`;
}

const authorSchema = z
  .object({
    type: z.enum(['user', 'ai', 'system']).default('user'),
    name: z.string().optional(),
    id: z.string().optional(),
  })
  .strict()
  .superRefine((author, context) => {
    if (author.type === 'ai' && (author.name ?? '').trim().length === 0) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'author.name is required when author.type is "ai" (ask the user what name to record).',
      });
    }
  });

const writeItemSchema = z
  .object({
    inventory_id: z.coerce.number().int().min(1).optional(),
    sku: z.string().optional(),
    marketplace: z.string().optional(),
    sales_channel: z.string().optional(),
    scenario_uuid: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
    forecast_period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
    units_sold: z.coerce.number().finite().min(0),
    sales_amount: z.coerce.number().finite().min(0),
    currency: z.string().length(3),
    note: z.string().optional(),
  })
  .strict()
  .refine((write) => Boolean(write.inventory_id || (write.sku && write.marketplace)), {
    message: 'Each write must include inventory_id OR (sku + marketplace).',
  });

const inputSchema = z
  .object({
    company_id: z.coerce.number().int().min(1),
    author: authorSchema.optional(),
    reason: z.string().min(10),
    dry_run: z.boolean().default(true).optional(),
    write_mode: z.enum(['append', 'replace']).default('append').optional(),
    data_type: z.enum(['forecast', 'actual']).default('forecast').optional(),
    idempotency_key: z.string().optional(),
    debug_sql: z.boolean().optional(),
    writes: z.array(writeItemSchema).min(1).max(500),
  })
  .strict();

async function isAuthorizedForCompany(
  companyId: number,
  context: ToolExecutionContext,
): Promise<boolean> {
  const permission = 'view:quicksight_group.sales_and_marketing_new';
  const permissionResponse = await neonPanelRequest<CompaniesWithPermissionResponse>({
    token: context.userToken,
    path: `/api/v1/permissions/${encodeURIComponent(permission)}/companies`,
  });
  return (permissionResponse.companies ?? [])
    .map((company) => company.company_id ?? company.companyId ?? company.id)
    .some((id) => id === companyId);
}

function resolvedItemFromRow(row: Record<string, unknown>): ResolvedItem | null {
  const inventoryId = Number(row.inventory_id);
  const sku = String(row.sku ?? '').trim();
  const marketplace = String(row.requested_marketplace ?? row.marketplace ?? '').trim();
  const amazonMarketplaceId = String(row.amazon_marketplace_id ?? '').trim();
  const countryCode = String(row.country_code ?? '').trim();
  if (!Number.isFinite(inventoryId) || inventoryId <= 0) return null;
  if (!sku || !marketplace || !amazonMarketplaceId || !countryCode) return null;
  return {
    inventoryId: Math.trunc(inventoryId),
    sku,
    marketplace,
    amazonMarketplaceId,
    countryCode,
  };
}

async function resolveItemsByInventoryId(
  companyId: number,
  inventoryIds: number[],
): Promise<Map<number, ResolvedItem>> {
  if (inventoryIds.length === 0) return new Map();
  const result = await runClickHouseQuery({
    query: `
SELECT
  inventory_id,
  sku,
  market_country_code AS marketplace,
  amazon_marketplace_id,
  market_country_code AS country_code
FROM etl.sku_dimensions
WHERE company_id = toUInt64(${companyId})
  AND has(${sqlUInt64Array(inventoryIds)}, inventory_id)
FORMAT JSON`,
  });
  const resolved = new Map<number, ResolvedItem>();
  for (const row of result.rows) {
    const item = resolvedItemFromRow(row);
    if (item) resolved.set(item.inventoryId, item);
  }
  return resolved;
}

async function resolveItemsBySku(
  companyId: number,
  pairs: Array<{ sku: string; marketplace: string }>,
): Promise<Map<string, ResolvedItem>> {
  if (pairs.length === 0) return new Map();
  const values = pairs
    .map((pair) => `(${sqlStringLiteral(pair.sku)}, ${sqlStringLiteral(pair.marketplace)})`)
    .join(',\n    ');
  const result = await runClickHouseQuery({
    query: `
SELECT
  dimensions.inventory_id,
  dimensions.sku,
  requested.marketplace AS requested_marketplace,
  dimensions.amazon_marketplace_id,
  dimensions.market_country_code AS country_code
FROM etl.sku_dimensions AS dimensions
INNER JOIN VALUES(
  'sku String, marketplace String',
    ${values}
) AS requested
  ON lowerUTF8(trimBoth(dimensions.sku)) = lowerUTF8(trimBoth(requested.sku))
 AND (
   lowerUTF8(trimBoth(dimensions.market_country_code)) = lowerUTF8(trimBoth(requested.marketplace))
   OR lowerUTF8(trimBoth(dimensions.amazon_marketplace_id)) = lowerUTF8(trimBoth(requested.marketplace))
 )
WHERE dimensions.company_id = toUInt64(${companyId})
FORMAT JSON`,
  });
  const resolved = new Map<string, ResolvedItem>();
  for (const row of result.rows) {
    const item = resolvedItemFromRow(row);
    if (item) resolved.set(`${item.sku.toLowerCase()}|${item.marketplace.toLowerCase()}`, item);
  }
  return resolved;
}

export function registerForecastingWriteSalesForecastTool(registry: ToolRegistry) {
  const toolJsonPath = path.join(__dirname, 'tool.json');
  let specJson: ToolSpecJson | undefined;
  try {
    if (fs.existsSync(toolJsonPath)) {
      specJson = JSON.parse(fs.readFileSync(toolJsonPath, 'utf8')) as ToolSpecJson;
    }
  } catch {
    specJson = undefined;
  }

  registry.register({
    name: 'forecasting_write_sales_forecast',
    description: 'Validate and write manual forecast overrides through the NeonPanel Forecast API.',
    isConsequential: true,
    inputSchema,
    outputSchema: specJson?.outputSchema ?? { type: 'object', additionalProperties: true },
    specJson,
    execute: async (args, context) => {
      const parsed = inputSchema.parse(args);
      const companyId = Math.trunc(parsed.company_id);
      const warnings: string[] = [];
      if (!(await isAuthorizedForCompany(companyId, context))) {
        return {
          dry_run: true,
          accepted: 0,
          written: 0,
          items: [],
          meta: { warnings: ['Not authorized for requested company_id.'] },
        };
      }

      if ((parsed.data_type ?? 'forecast') === 'actual') {
        return {
          dry_run: true,
          accepted: 0,
          written: 0,
          items: [],
          meta: {
            warnings: [
              'data_type=actual is not supported: sales actuals are published by the forecasting pipeline. Only manual forecast overrides (data_type=forecast) can be written.',
            ],
          },
        };
      }

      const dryRun = parsed.dry_run ?? true;
      const writeMode = parsed.write_mode ?? 'append';
      warnings.push(
        'Audit metadata (author, reason, note, idempotency_key) is not persisted: the NeonPanel Forecast API stores no author. Downstream readers see origin=mcp.',
      );

      const inventoryIds = [...new Set(
        parsed.writes
          .map((write) => write.inventory_id)
          .filter((id): id is number => id !== undefined),
      )];
      const skuPairs = [...new Map(
        parsed.writes
          .filter((write) => !write.inventory_id && write.sku && write.marketplace)
          .map((write) => {
            const pair = { sku: write.sku!.trim(), marketplace: write.marketplace!.trim() };
            return [`${pair.sku.toLowerCase()}|${pair.marketplace.toLowerCase()}`, pair] as const;
          }),
      ).values()];

      let byInventoryId: Map<number, ResolvedItem>;
      let bySku: Map<string, ResolvedItem>;
      try {
        [byInventoryId, bySku] = await Promise.all([
          resolveItemsByInventoryId(companyId, inventoryIds),
          resolveItemsBySku(companyId, skuPairs),
        ]);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown ClickHouse error.';
        const details = isAppError(error) ? { code: error.code, details: error.details } : undefined;
        return {
          dry_run: true,
          accepted: 0,
          written: 0,
          items: [],
          meta: { warnings, error: { message, ...(details ? { details } : {}) } },
        };
      }

      const resolvedWrites = parsed.writes.map((write) => {
        if (write.inventory_id) return byInventoryId.get(write.inventory_id);
        const key = `${write.sku!.trim().toLowerCase()}|${write.marketplace!.trim().toLowerCase()}`;
        return bySku.get(key);
      });
      const items = parsed.writes.map((write, index) => {
        const resolved = resolvedWrites[index];
        return {
          status: resolved ? 'ok' : 'error',
          inventory_id: resolved?.inventoryId ?? write.inventory_id,
          sku: resolved?.sku ?? write.sku,
          marketplace: resolved?.marketplace ?? write.marketplace,
          forecast_period: write.forecast_period,
          scenario: { id: null, uuid: write.scenario_uuid, name: null },
          message: resolved
            ? dryRun ? 'Validated (dry run).' : 'Validated (ready to write).'
            : 'Validation failed: item was not found in the current ClickHouse inventory catalog.',
        };
      });
      const invalidRows = items.filter((item) => item.status === 'error');
      const accepted = items.length - invalidRows.length;
      if (invalidRows.length > 0) {
        warnings.push(`Refusing to write: ${invalidRows.length} row(s) failed validation.`);
        return { dry_run: true, accepted, written: 0, items, meta: { warnings } };
      }
      if (dryRun) return { dry_run: true, accepted, written: 0, items, meta: { warnings } };

      const rows: ForecastRow[] = parsed.writes.map((write, index) => {
        const resolved = resolvedWrites[index]!;
        return {
          scenario: write.scenario_uuid,
          marketplaceCode: resolved.countryCode,
          salesChannel: write.sales_channel?.trim() || 'Amazon',
          sku: resolved.sku,
          period: write.forecast_period,
          units: write.units_sold,
          salesAmount: write.sales_amount,
          currency: write.currency.toUpperCase(),
        };
      });

      let upsert;
      try {
        const companyUuid = await resolveCompanyUuid({ company_id: companyId }, context.userToken);
        upsert = await upsertForecastRows(context.userToken, companyUuid, rows);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown NeonPanel API error.';
        const details = isAppError(error) ? { code: error.code, details: error.details } : undefined;
        return {
          dry_run: false,
          accepted,
          written: 0,
          items,
          meta: {
            warnings: [...warnings, 'The write may be partial: items stored before the error stay; repeat the call to finish (it updates, never duplicates).'],
            error: { message, ...(details ? { details } : {}) },
          },
        };
      }

      warnings.push('Visible to readers after the next hourly refresh (Aurora -> ClickHouse/lakehouse).');
      return {
        dry_run: false,
        accepted,
        written: rows.length,
        items: items.map((item) => ({ ...item, message: `Written (${writeMode}).` })),
        meta: { warnings, api: upsert },
      };
    },
  });
}
