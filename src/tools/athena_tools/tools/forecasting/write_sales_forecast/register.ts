import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { NeonPanelApiError } from '../../../../../clients/neonpanel-api';
import type { ToolRegistry, ToolSpecJson } from '../../../../types';
import { resolveCompanyUuid } from '../../supply_chain/planning-rest';
import {
  itemErrorsByIndex,
  listScenarios,
  resolveScenarioNames,
  toApiItem,
  upsertForecasts,
  type ForecastWrite,
} from './forecast-api';

const authorSchema = z
  .object({
    type: z.enum(['user', 'ai']).default('ai'),
    name: z.string().optional(),
  })
  .strict();

const writeItemSchema = z
  .object({
    inventory_id: z.coerce.number().int().min(1).optional(),
    sku: z.string().optional(),
    marketplace: z
      .string()
      .trim()
      .regex(/^[A-Za-z]{2}$/, 'marketplace must be a two-letter country code (US, DE, UK, ...).')
      .refine((code) => code.toUpperCase() !== 'EU', 'EU is not a marketplace: use the country code (DE, FR, IT, ES, ...).'),
    sales_channel: z.string().optional(),
    scenario_id: z.coerce.number().int().min(1).optional(),
    scenario: z.string().trim().min(1).optional(),
    forecast_period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
    units_sold: z.coerce.number().finite().min(0),
    sales_amount: z.coerce.number().finite().min(0),
    currency: z.string().length(3).optional(),
    note: z.string().optional(),
  })
  .strict()
  .refine((write) => Boolean(write.inventory_id || write.sku?.trim()), {
    message: 'Each write must include inventory_id or sku.',
  })
  .refine((write) => Boolean(write.scenario_id || write.scenario), {
    message: 'Each write must include scenario_id or scenario (name).',
  });

const inputSchema = z
  .object({
    company_id: z.coerce.number().int().min(1),
    author: authorSchema.optional(),
    reason: z.string().trim().min(10),
    dry_run: z.boolean().default(true).optional(),
    writes: z.array(writeItemSchema).min(1).max(500),
  })
  .strict()
  .superRefine((input, context) => {
    const author = input.author ?? { type: 'ai' };
    if (author.type === 'ai' && !(author.name ?? '').trim()) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['author', 'name'],
        message: 'author.name is required for AI-authored writes (author.type defaults to "ai"): pass the agent name, or author.type="user" when the user entered the values.',
      });
    }
  });

type WriteResult = {
  index: number;
  status: 'created' | 'updated' | 'unchanged' | 'error';
  uuid: string | null;
  inventory_id?: number;
  sku?: string;
  marketplace: string;
  forecast_period: string;
  scenario_id: number | null;
  message?: string;
};

function describeRow(write: ForecastWrite, index: number, scenarioId: number | null): WriteResult {
  return {
    index,
    status: 'error',
    uuid: null,
    ...(write.inventory_id !== undefined ? { inventory_id: write.inventory_id } : {}),
    ...(write.sku ? { sku: write.sku.trim() } : {}),
    marketplace: write.marketplace.trim().toUpperCase(),
    forecast_period: write.forecast_period,
    scenario_id: scenarioId,
  };
}

function rejected(items: WriteResult[], warnings: string[], errors?: unknown) {
  return {
    dry_run: true,
    accepted: 0,
    written: 0,
    items,
    meta: { warnings: [...warnings, 'Nothing was written: the whole batch is rejected when any row fails validation.'], ...(errors ? { errors } : {}) },
  };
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
    description: 'Validate and write manual sales forecast rows through the NeonPanel Forecast API (PUT /forecasts).',
    isConsequential: true,
    inputSchema,
    outputSchema: specJson?.outputSchema ?? { type: 'object', additionalProperties: true },
    specJson,
    execute: async (args, context) => {
      const parsed = inputSchema.parse(args);
      const writes = parsed.writes as ForecastWrite[];
      const dryRun = parsed.dry_run ?? true;
      const author = parsed.author ?? { type: 'ai' as const };
      const companyUuid = await resolveCompanyUuid({ company_id: parsed.company_id }, context.userToken);

      const names = [...new Set(writes.filter((write) => !write.scenario_id).map((write) => write.scenario!))];
      let scenarioIds = new Map<string, number>();
      if (names.length > 0) {
        const scenarios = await listScenarios(context.userToken, companyUuid);
        const resolved = resolveScenarioNames(names, scenarios);
        if (resolved.unknown.length > 0) {
          const available = scenarios.map((scenario) => `${scenario.id}: ${scenario.name}`).join('; ');
          const unknown = new Set(resolved.unknown);
          return rejected(
            writes.map((write, index) => ({
              ...describeRow(write, index, write.scenario_id ?? null),
              ...(write.scenario && unknown.has(write.scenario) ? { message: `scenario: unknown scenario "${write.scenario}".` } : {}),
            })),
            [`Unknown scenario name(s): ${resolved.unknown.join(', ')}. Available scenarios: ${available || 'none'}.`],
          );
        }
        scenarioIds = resolved.ids;
      }
      const scenarioIdOf = (write: ForecastWrite) => write.scenario_id ?? scenarioIds.get(write.scenario!)!;

      const body = {
        reason: parsed.reason,
        origin: 'mcp' as const,
        author_type: author.type,
        ...(author.name?.trim() ? { author_name: author.name.trim() } : {}),
        dry_run: dryRun,
        items: writes.map((write) => toApiItem(write, scenarioIdOf(write))),
      };

      let response;
      try {
        response = await upsertForecasts(context.userToken, companyUuid, body);
      } catch (error) {
        if (!(error instanceof NeonPanelApiError) || error.status !== 422) throw error;
        const details = (error.details ?? {}) as { message?: unknown; errors?: unknown };
        const { byIndex, batch } = itemErrorsByIndex(details.errors);
        return rejected(
          writes.map((write, index) => {
            const messages = byIndex.get(index);
            return { ...describeRow(write, index, scenarioIdOf(write)), ...(messages ? { message: messages.join(' ') } : {}) };
          }),
          [...batch, ...(batch.length === 0 && typeof details.message === 'string' ? [details.message] : [])],
          details.errors,
        );
      }

      const statusByIndex = new Map((response.items ?? []).map((item) => [item.index, item]));
      const items: WriteResult[] = writes.map((write, index) => {
        const result = statusByIndex.get(index);
        return {
          ...describeRow(write, index, scenarioIdOf(write)),
          status: result?.status ?? 'error',
          uuid: result?.uuid ?? null,
          ...(result ? {} : { message: 'No result returned for this row.' }),
        };
      });
      const changed = items.filter((item) => item.status === 'created' || item.status === 'updated').length;
      return {
        dry_run: response.dry_run ?? dryRun,
        accepted: items.filter((item) => item.status !== 'error').length,
        written: (response.dry_run ?? dryRun) ? 0 : changed,
        items,
        meta: {
          warnings: dryRun ? ['Dry run: validated by NeonPanel, nothing was written. Call again with dry_run=false to write.'] : [],
        },
      };
    },
  });
}
