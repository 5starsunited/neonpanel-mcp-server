import { z } from 'zod';
import type { ToolRegistry } from '../../../../types';
import {
  activeRegions,
  allowedCompanyIds,
  asinSchema,
  companyIdsSql,
  inMarketplace,
  insert,
  loadRegionRows,
  loadSettings,
  marketplaceSchema,
  nextCaptureDate,
  nowVersion,
  projectedMonthlyCostByMarket,
  query,
  regionCodeSchema,
} from '../_common';
import { US_MARKETPLACE_ID, marketFor, supportedMarketsText } from '../_markets';
import { dmColumns, latestSql, tsOut } from '../_state';

/**
 * Every column of the latest version of each of a company's tracked ASINs, inactive ones included
 * (a write re-activates, a deactivate copies the stored row). Arrays come back as JSON, timestamps in
 * the 'YYYY-MM-DD hh:mm:ss.fff' text form, both of which round-trip into the INSERT.
 */
export function buildCurrentTrackedSql(companyId: number): string {
  const columns = dmColumns('dm_tracked_asins').map((c) => {
    if (c === 'region_codes' || c === 'tags') return `CAST(${c} AS JSON) AS ${c}`;
    if (c === 'created_at' || c === 'updated_at' || c === 'version') return `${tsOut(c)} AS ${c}`;
    return c;
  });
  return `SELECT ${columns.join(', ')}\nFROM ${latestSql('dm_tracked_asins', `company_id = ${companyIdsSql([companyId])}`)} AS t`;
}

const writeItemSchema = z
  .object({
    marketplace: marketplaceSchema.describe(
      `Country code or Amazon marketplace id. Supported: ${supportedMarketsText()} (UK = GB). The ASIN is captured only in that marketplace's regions, on its Amazon site.`,
    ),
    asin: asinSchema,
    parent_asin: z.string().max(20).nullable().optional(),
    product_family: z.string().max(200).nullable().optional(),
    brand: z.string().max(200).nullable().optional(),
    priority: z.number().int().min(1).max(5).nullable().optional().describe('1 = most important; used to sort lists and digests.'),
    expected_seller: z.string().max(200).nullable().optional().describe('Our seller name; a buy box held by anyone else is NO_BUYBOX (Red).'),
    region_codes: z
      .array(regionCodeSchema)
      .max(20)
      .nullable()
      .optional()
      .describe("Null/empty = every active region of the ASIN's marketplace. Listed codes must be regions of that marketplace."),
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
      'Adds, updates, deactivates or resets the ASINs a company tracks in the Amazon Delivery Monitor, in any supported Amazon marketplace (US, CA, MX, BR, UK, IE, DE, FR, IT, ES, NL, BE, PL, SE, TR, AE, SA, EG, IN, JP, AU, SG). ' +
      "Each ASIN is captured daily in the regions of its own marketplace on that marketplace's Amazon site. Consequential: ~$0.0015 per ASIN per region per day. " +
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

      const current = (await query(buildCurrentTrackedSql(companyId))) as Existing[];
      const key = (m: string, a: string) => `${m}|${a}`;
      const byKey = new Map(current.map((r) => [key(String(r.marketplace_id), String(r.asin)), r]));
      const countByMarket = (rows: Existing[]) => {
        const m = new Map<string, number>();
        for (const r of rows) {
          if (Number(r.is_active) !== 1) continue;
          const id = String(r.marketplace_id || US_MARKETPLACE_ID);
          m.set(id, (m.get(id) ?? 0) + 1);
        }
        return m;
      };
      const activeBefore = current.filter((r) => Number(r.is_active) === 1).length;

      const regionRows = await loadRegionRows([companyId]);
      const regions = activeRegions(regionRows, companyId);
      if (action === 'write') {
        for (const w of writes) {
          const own = new Set(inMarketplace(regions, w.marketplace).map((r) => r.region_code));
          const label = marketFor(w.marketplace)?.country ?? w.marketplace;
          if (own.size === 0) {
            return { dry_run: dryRun, action, error: `No active region for marketplace ${label}; add one with delivery_monitor_write_regions first.` };
          }
          const bad = (w.region_codes ?? []).filter((c) => !own.has(c));
          if (bad.length > 0) {
            return {
              dry_run: dryRun,
              action,
              error: `Region code(s) ${bad.join(', ')} are not active regions of marketplace ${label} (ASIN ${w.asin}).`,
              active_regions: Array.from(own),
            };
          }
        }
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
          const marketplaceId = w.marketplace;
          const k = key(marketplaceId, w.asin);
          if (seen.has(k)) return { dry_run: dryRun, action, error: `Duplicate ASIN in writes: ${w.asin} (${marketFor(marketplaceId)?.country}).` };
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
      const after = new Map(byKey);
      for (const r of rows) after.set(key(String(r.marketplace_id), String(r.asin)), r as Existing);
      const byMarketBefore = countByMarket(current);
      const byMarketAfter = countByMarket(Array.from(after.values()));
      const touched = Array.from(new Set(rows.map((r) => String(r.marketplace_id || US_MARKETPLACE_ID))));
      const settings = await loadSettings(companyId);
      const now = new Date();
      const costAfter = projectedMonthlyCostByMarket(byMarketAfter, regions);
      const result = {
        dry_run: dryRun,
        action,
        added,
        updated,
        deactivated,
        active_before: activeBefore,
        active_after: activeAfter,
        max_tracked_asins: settings.max_tracked_asins,
        active_by_marketplace: Object.fromEntries(
          Array.from(byMarketAfter.entries()).map(([id, n]) => [marketFor(id)?.country ?? id, n]),
        ),
        active_regions: Object.fromEntries(
          touched.map((id) => [marketFor(id)?.country ?? id, inMarketplace(regions, id).map((r) => r.region_code)]),
        ),
        projected_monthly_cost_usd: costAfter,
        projected_monthly_cost_change_usd:
          Math.round((costAfter - projectedMonthlyCostByMarket(byMarketBefore, regions)) * 100) / 100,
        first_capture_dates: Object.fromEntries(
          touched.flatMap((id) => inMarketplace(regions, id)).map((r) => [r.region_code, nextCaptureDate(r, now)]),
        ),
      };
      if (activeAfter > settings.max_tracked_asins) {
        return { ...result, error: `Active tracked ASINs would be ${activeAfter}, above the company maximum of ${settings.max_tracked_asins}.` };
      }
      if (dryRun) return { ...result, message: `Dry run: ${rows.length} row(s) validated. Set dry_run=false to persist.` };

      await insert('dm_tracked_asins', rows);
      return { ...result, written: rows.length, message: `${rows.length} tracked ASIN row(s) written for company_id=${companyId}.` };
    },
  });
}
