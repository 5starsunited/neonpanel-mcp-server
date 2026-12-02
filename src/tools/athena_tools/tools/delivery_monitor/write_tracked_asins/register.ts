import { z } from 'zod';
import type { ToolRegistry } from '../../../../types';
import { resolveMarketplaceIds } from '../../brand_analytics/_clickhouse';
import {
  activeRegions,
  allowedCompanyIds,
  asinSchema,
  companyIdsSql,
  insert,
  loadRegionRows,
  loadSettings,
  nextCaptureDate,
  nowVersion,
  projectedMonthlyCost,
  query,
  regionCodeSchema,
} from '../_common';

const STATE_TABLE = 'analytics.dm_tracked_asins';
const STATE_COLUMNS = [
  'company_id', 'marketplace_id', 'asin', 'parent_asin', 'product_family', 'brand', 'priority',
  'expected_seller', 'region_codes', 'tags', 'notes', 'is_active', 'created_at', 'updated_at',
  'updated_by', 'reason', 'version',
];

const writeItemSchema = z
  .object({
    marketplace: z.string().min(1).max(20).describe('Country code (US) or Amazon marketplace id. US only in v1.'),
    asin: asinSchema,
    parent_asin: z.string().max(20).nullable().optional(),
    product_family: z.string().max(200).nullable().optional(),
    brand: z.string().max(200).nullable().optional(),
    priority: z.number().int().min(1).max(5).nullable().optional().describe('1 = most important. Over budget, only 1-2 are captured.'),
    expected_seller: z.string().max(200).nullable().optional().describe('Our seller name; a buy box held by anyone else is NO_BUYBOX (Red).'),
    region_codes: z.array(regionCodeSchema).max(20).nullable().optional().describe('Null/empty = every active region.'),
    tags: z.array(z.string().min(1).max(100)).max(20).nullable().optional(),
    notes: z.string().max(500).nullable().optional(),
  })
  .strict();

export const inputSchema = z
  .object({
    company_id: z.coerce.number().int().min(1),
    reason: z.string().min(5),
    action: z.enum(['write', 'deactivate', 'reset']).default('write').optional(),
    dry_run: z.boolean().default(true).optional(),
    writes: z.array(writeItemSchema).min(1).max(200).optional(),
  })
  .strict();

type Existing = Record<string, unknown> & { asin: string; marketplace_id: string; is_active: number };

/** Fields a write omits keep their stored value; explicit null clears them. */
export function mergeRow(
  existing: Existing | undefined,
  w: z.infer<typeof writeItemSchema>,
  base: { companyId: number; marketplaceId: string; version: string; userId: string; reason: string },
): Record<string, unknown> {
  const pick = <T>(value: T | null | undefined, stored: unknown, empty: T): T =>
    value === undefined ? ((stored as T) ?? empty) : value ?? empty;
  return {
    company_id: base.companyId,
    marketplace_id: base.marketplaceId,
    asin: w.asin,
    parent_asin: pick(w.parent_asin, existing?.parent_asin, ''),
    product_family: pick(w.product_family, existing?.product_family, ''),
    brand: pick(w.brand, existing?.brand, ''),
    priority: pick(w.priority, existing?.priority, 0),
    expected_seller: pick(w.expected_seller, existing?.expected_seller, ''),
    region_codes: pick(w.region_codes, existing?.region_codes, [] as string[]),
    tags: pick(w.tags, existing?.tags, [] as string[]),
    notes: pick(w.notes, existing?.notes, ''),
    is_active: 1,
    created_at: existing ? existing.created_at : base.version,
    updated_at: base.version,
    updated_by: base.userId,
    reason: base.reason,
    version: base.version,
  };
}

export function registerDeliveryMonitorWriteTrackedAsinsTool(registry: ToolRegistry) {
  registry.register({
    name: 'delivery_monitor_write_tracked_asins',
    description:
      'Adds, updates, deactivates or resets the ASINs a company tracks in the Amazon Delivery Monitor. Consequential: tracked ASINs are captured daily at a cost (~$0.0015 per ASIN per region per day). ' +
      "action='write' upserts on (company, marketplace, asin) and re-activates deactivated rows; omitted fields keep their stored value. " +
      "action='deactivate' soft-deletes the given ASINs; action='reset' deactivates all of the company's ASINs. " +
      'dry_run defaults to true and returns the diff (added / updated / deactivated) and the projected monthly cost; set dry_run=false to persist. ' +
      'Refuses when the active count would exceed the company max (default 1,000). New ASINs are picked up by the next scheduled run (first_capture_dates).',
    isConsequential: true,
    inputSchema,
    outputSchema: { type: 'object', additionalProperties: true },
    execute: async (args, context) => {
      const parsed = inputSchema.parse(args);
      const companyId = parsed.company_id;
      const action = parsed.action ?? 'write';
      const dryRun = parsed.dry_run !== false;
      const writes = parsed.writes ?? [];
      const userId = context.subject ?? 'unknown';

      if ((await allowedCompanyIds([companyId], context)).length === 0) {
        return { dry_run: dryRun, action, error: 'Not authorized for this company.' };
      }
      if (action !== 'reset' && writes.length === 0) {
        return { dry_run: dryRun, action, error: `writes array is required for action=${action}.` };
      }

      const marketplaceIds = await resolveMarketplaceIds(writes.map((w) => w.marketplace));
      const unresolved = Array.from(
        new Set(writes.map((w) => w.marketplace.trim()).filter((m) => !marketplaceIds.has(m.toLowerCase()))),
      );
      if (unresolved.length > 0) return { dry_run: dryRun, action, error: `Unknown marketplace(s): ${unresolved.join(', ')}.` };

      const current = (await query(
        `SELECT * FROM analytics.dm_tracked_asins FINAL WHERE company_id = ${companyIdsSql([companyId])}`,
      )) as Existing[];
      const key = (m: string, a: string) => `${m}|${a}`;
      const byKey = new Map(current.map((r) => [key(String(r.marketplace_id), String(r.asin)), r]));
      const activeBefore = current.filter((r) => Number(r.is_active) === 1).length;

      const regionRows = await loadRegionRows([companyId]);
      const regions = activeRegions(regionRows, companyId);
      const knownCodes = new Set(regions.map((r) => r.region_code));
      const badRegions = Array.from(
        new Set(writes.flatMap((w) => w.region_codes ?? []).filter((c) => !knownCodes.has(c))),
      );
      if (action === 'write' && badRegions.length > 0) {
        return { dry_run: dryRun, action, error: `Unknown or inactive region_code(s): ${badRegions.join(', ')}.`, active_regions: Array.from(knownCodes) };
      }

      const version = nowVersion();
      const added: string[] = [];
      const updated: string[] = [];
      const deactivated: string[] = [];
      const rows: Record<string, unknown>[] = [];

      if (action === 'reset') {
        for (const r of current) {
          if (Number(r.is_active) !== 1) continue;
          deactivated.push(String(r.asin));
          rows.push({ ...r, is_active: 0, updated_at: version, updated_by: userId, reason: parsed.reason, version });
        }
      } else {
        const seen = new Set<string>();
        for (const w of writes) {
          const marketplaceId = marketplaceIds.get(w.marketplace.trim().toLowerCase()) ?? '';
          const k = key(marketplaceId, w.asin);
          if (seen.has(k)) return { dry_run: dryRun, action, error: `Duplicate ASIN in writes: ${w.asin}.` };
          seen.add(k);
          const existing = byKey.get(k);
          if (action === 'deactivate') {
            if (!existing || Number(existing.is_active) !== 1) continue;
            deactivated.push(w.asin);
            rows.push({ ...existing, is_active: 0, updated_at: version, updated_by: userId, reason: parsed.reason, version });
            continue;
          }
          (existing && Number(existing.is_active) === 1 ? updated : added).push(w.asin);
          rows.push(mergeRow(existing, w, { companyId, marketplaceId, version, userId, reason: parsed.reason }));
        }
      }

      const activeAfter = activeBefore + added.length - deactivated.length;
      const settings = await loadSettings(companyId);
      const now = new Date();
      const result = {
        dry_run: dryRun,
        action,
        added,
        updated,
        deactivated,
        active_before: activeBefore,
        active_after: activeAfter,
        max_tracked_asins: settings.max_tracked_asins,
        active_regions: regions.map((r) => r.region_code),
        projected_monthly_cost_usd: projectedMonthlyCost(activeAfter, regions.length),
        projected_monthly_cost_change_usd:
          projectedMonthlyCost(activeAfter, regions.length) - projectedMonthlyCost(activeBefore, regions.length),
        first_capture_dates: Object.fromEntries(regions.map((r) => [r.region_code, nextCaptureDate(r, now)])),
      };
      if (activeAfter > settings.max_tracked_asins) {
        return { ...result, error: `Active tracked ASINs would be ${activeAfter}, above the company maximum of ${settings.max_tracked_asins}.` };
      }
      if (dryRun) return { ...result, message: `Dry run: ${rows.length} row(s) validated. Set dry_run=false to persist.` };

      await insert(STATE_TABLE, STATE_COLUMNS, rows);
      return { ...result, written: rows.length, message: `${rows.length} tracked ASIN row(s) written for company_id=${companyId}.` };
    },
  });
}
