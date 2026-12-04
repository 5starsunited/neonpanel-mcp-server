import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { runClickHouseQuery } from '../../../../../clients/clickhouse';
import { neonPanelRequest } from '../../../../../clients/neonpanel-api';
import { AppError } from '../../../../../lib/errors';
import type { ToolExecutionContext, ToolRegistry, ToolSpecJson } from '../../../../types';
import { loadTextFile } from '../../../runtime/load-assets';
import { renderSqlTemplate } from '../../../runtime/render-sql';
import { THUMBNAIL_SIZES, type ThumbnailSize } from './image';
import {
  resolveThumbnails,
  summarizeThumbnailResult,
  type SnapshotImageRow,
  type ThumbnailItemRequest,
  type ThumbnailResult,
} from './service';
import { getDefaultThumbnailStore, type ThumbnailStore } from './store';

export const TOOL_NAME = 'catalog_get_product_thumbnails';

// A company is visible to the caller if they hold any of these (same gate as the
// catalog lookup and planning tools that already expose asin_img_path).
const PERMISSIONS = [
  'view:quicksight_group.inventory_management_new',
  'view:quicksight_group.finance-new',
  'view:quicksight_group.business_planning_new',
];

const asinItem = z
  .object({
    asin: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9]{10}$/, 'asin must be 10 letters or digits')
      .transform((v) => v.toUpperCase()),
    marketplace: z
      .string()
      .trim()
      .regex(/^[A-Za-z]{2}$/, 'marketplace must be a two-letter country code')
      .transform((v) => v.toUpperCase())
      .optional(),
  })
  .strict();

const inventoryItem = z.object({ inventory_id: z.number().int().min(1) }).strict();

export const strictInputSchema = z
  .object({
    company_id: z.number().int().min(1),
    items: z.array(z.union([asinItem, inventoryItem])).min(1).max(50),
    size: z
      .number()
      .int()
      .refine((v): v is ThumbnailSize => (THUMBNAIL_SIZES as readonly number[]).includes(v), {
        message: `size must be one of ${THUMBNAIL_SIZES.join(', ')}`,
      })
      .default(96),
  })
  .strict();

export type ThumbnailToolInput = {
  company_id: number;
  items: ThumbnailItemRequest[];
  size: ThumbnailSize;
};

/** Validates raw arguments; throws AppError code invalid_input with readable reasons. */
export function parseThumbnailInput(raw: unknown): ThumbnailToolInput {
  const parsed = strictInputSchema.safeParse(raw);
  if (!parsed.success) {
    const reasons = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`)
      .join('; ');
    throw new AppError(`invalid_input: ${reasons}`, { status: 400, code: 'invalid_input' });
  }
  return parsed.data as ThumbnailToolInput;
}

function sqlStringLiteral(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

/** Fills the SQL template. Inputs are already validated (ASIN/ints), and still escaped. */
export function buildThumbnailQuery(template: string, input: ThumbnailToolInput): string {
  const asins = input.items.flatMap((i) => ('asin' in i ? [i.asin.toUpperCase()] : []));
  const ids = input.items.flatMap((i) => ('inventory_id' in i ? [Math.trunc(i.inventory_id)] : []));
  return renderSqlTemplate(template, {
    company_id: String(Math.trunc(input.company_id)),
    asins_array: `CAST([${asins.map(sqlStringLiteral).join(',')}] AS Array(String))`,
    inventory_ids_array: `CAST([${ids.map((n) => `toInt64(${n})`).join(',')}] AS Array(Int64))`,
  });
}

type CompaniesWithPermissionResponse = {
  companies?: Array<{ company_id?: number; companyId?: number; id?: number } | null>;
};

async function callerCanAccessCompany(companyId: number, context: ToolExecutionContext): Promise<boolean> {
  const responses = await Promise.allSettled(
    PERMISSIONS.map((permission) =>
      neonPanelRequest<CompaniesWithPermissionResponse>({
        token: context.userToken,
        path: `/api/v1/permissions/${encodeURIComponent(permission)}/companies`,
      }),
    ),
  );
  return responses.some(
    (r) =>
      r.status === 'fulfilled' &&
      (r.value.companies ?? []).some((c) => c && (c.company_id ?? c.companyId ?? c.id) === companyId),
  );
}

export type ThumbnailToolDeps = {
  canAccess: (companyId: number, context: ToolExecutionContext) => Promise<boolean>;
  loadRows: (input: ThumbnailToolInput) => Promise<SnapshotImageRow[]>;
  store: () => ThumbnailStore;
  render?: Parameters<typeof resolveThumbnails>[3]['render'];
};

export async function executeThumbnailTool(
  raw: unknown,
  context: ToolExecutionContext,
  deps: ThumbnailToolDeps,
): Promise<{ company_id: number; size: ThumbnailSize; items: ThumbnailResult[] }> {
  const input = parseThumbnailInput(raw);

  if (!(await deps.canAccess(input.company_id, context))) {
    throw new AppError(`forbidden: you do not have access to company ${input.company_id}.`, {
      status: 403,
      code: 'forbidden',
    });
  }

  const rows = await deps.loadRows(input);
  const items = await resolveThumbnails(input.items, rows, input.size, {
    store: deps.store(),
    render: deps.render,
  });
  return { company_id: input.company_id, size: input.size, items };
}

export function registerCatalogGetProductThumbnailsTool(registry: ToolRegistry): void {
  const toolJsonPath = path.join(__dirname, 'tool.json');
  const sqlPath = path.join(__dirname, 'query.sql');

  let specJson: ToolSpecJson | undefined;
  try {
    if (fs.existsSync(toolJsonPath)) {
      specJson = JSON.parse(fs.readFileSync(toolJsonPath, 'utf-8')) as ToolSpecJson;
    }
  } catch {
    specJson = undefined;
  }

  const deps: ThumbnailToolDeps = {
    canAccess: callerCanAccessCompany,
    loadRows: async (input) => {
      const template = await loadTextFile(sqlPath);
      const result = await runClickHouseQuery({ query: buildThumbnailQuery(template, input), timeoutMs: 15_000 });
      return result.rows as SnapshotImageRow[];
    },
    store: getDefaultThumbnailStore,
  };

  registry.register({
    name: specJson?.name ?? TOOL_NAME,
    description:
      specJson?.description ??
      'For pages and apps, not for chat: product thumbnails as base64 JPEG for artifact pages.',
    // Loose here on purpose: strict validation runs inside execute so bad input
    // comes back as a readable invalid_input error. tools/list uses tool.json.
    inputSchema: z.object({}).passthrough(),
    outputSchema: specJson?.outputSchema ?? { type: 'object', additionalProperties: true },
    isConsequential: false,
    specJson,
    execute: (args, context) => executeThumbnailTool(args, context, deps),
    toText: (result) => summarizeThumbnailResult(result as { items?: ThumbnailResult[]; size?: number }),
  });
}
