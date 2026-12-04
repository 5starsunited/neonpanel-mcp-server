import { z } from 'zod';
import type { ToolRegistry } from '../../../../types';
import {
  REGION_COLUMNS,
  activeTrackedCounts,
  allowedCompanyIds,
  effectiveRegions,
  inMarketplace,
  insert,
  isValidTimeZone,
  loadRegionRows,
  marketplaceSchema,
  nowVersion,
  SCHEDULE_SPEEDS,
  projectedMonthlyCostByMarket,
  regionCodeSchema,
  regionTarget,
  type RegionRow,
} from '../_common';
import { US_MARKETPLACE_ID, marketFor, supportedMarketsText } from '../_markets';

/** Per marketplace: every active region multiplies that marketplace's daily cost. */
const MAX_ACTIVE_REGIONS_PER_MARKETPLACE = 10;

export const COORDINATE_PATTERN = /^-?\d{1,2}(\.\d+)?,-?\d{1,3}(\.\d+)?,\d+(\.\d+)?$/;

const writeItemSchema = z
  .object({
    region_code: regionCodeSchema,
    marketplace: marketplaceSchema
      .optional()
      .describe(`Amazon marketplace of the region (${supportedMarketsText()}; UK = GB). A new region defaults to US. Changing it resets location_code.`),
    zip: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9][A-Za-z0-9 -]{1,11}$/, 'Postal code: 2-12 letters, digits, spaces or dashes.')
      .optional()
      .describe('Postal code in the marketplace country (US 5-digit ZIP, UK outward code like SW1A, DE 10115, JP 1000001, ...). A label only when location_coordinate is set.'),
    location_coordinate: z
      .string()
      .trim()
      .regex(COORDINATE_PATTERN, "'lat,lng,radius', e.g. 51.5014,-0.1419,200")
      .nullable()
      .optional()
      .describe('Post by coordinate instead of postal code (radius >= 200). Use where the postal code has no DataForSEO location (e.g. the UAE). null clears it.'),
    language_code: z
      .string()
      .regex(/^[a-z]{2}_[A-Z]{2}$/, 'Like en_GB or de_DE.')
      .nullable()
      .optional()
      .describe('DataForSEO language; omit or null for the marketplace default (e.g. de_DE for DE). Override only if DataForSEO rejects the default.'),
    timezone: z.string().min(3).max(64).optional().describe('IANA name, e.g. America/Denver, Europe/Berlin.'),
    capture_time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'HH:MM, 24h').optional().describe('Local time; the worker runs hourly, so the capture happens during this hour.'),
    location_code: z.number().int().min(1).optional().describe('DataForSEO location_code. Omit to resolve from the postal code on the next run.'),
    speed: z
      .enum(SCHEDULE_SPEEDS)
      .optional()
      .describe("Daily capture queue: 'standard' ($0.0015 per ASIN, results within ~45 min) or 'priority' ($0.003, within ~1 min). Omit to keep the current speed."),
  })
  .strict();

export const inputSchema = z
  .object({
    company_id: z.coerce.number().int().min(1),
    reason: z.string().min(5),
    action: z.enum(['write', 'deactivate', 'reset']).default('write').optional(),
    dry_run: z.boolean().default(true).optional(),
    writes: z.array(writeItemSchema).min(1).max(20).optional(),
  })
  .strict();

type Effective = RegionRow & { source?: string };

/** The region row a write produces, or an error. Fields omitted keep their current value. */
export function buildRegionRow(
  w: z.infer<typeof writeItemSchema>,
  existing: Effective | undefined,
  companyId: number,
): { row: RegionRow } | { error: string } {
  const marketplaceId = w.marketplace ?? existing?.marketplace_id ?? US_MARKETPLACE_ID;
  const zip = w.zip ?? existing?.zip;
  const timezone = w.timezone ?? existing?.timezone;
  const captureTime = w.capture_time ?? existing?.capture_time;
  if (!zip || !timezone || !captureTime) {
    return { error: `New region ${w.region_code} needs zip (postal code), timezone and capture_time (and marketplace, default US).` };
  }
  if (marketplaceId === US_MARKETPLACE_ID && !/^\d{5}$/.test(zip)) return { error: `US region ${w.region_code} needs a 5-digit ZIP.` };
  if (!isValidTimeZone(timezone)) return { error: `Unknown timezone: ${timezone}.` };
  const coordinate = w.location_coordinate === undefined ? existing?.location_coordinate ?? '' : w.location_coordinate ?? '';
  if (coordinate) {
    const [lat, lng, radius] = coordinate.split(',').map(Number);
    if (Math.abs(lat) > 90 || Math.abs(lng) > 180 || radius < 199.9) {
      return { error: `location_coordinate for ${w.region_code} must be lat (-90..90), lng (-180..180), radius >= 200.` };
    }
  }
  const locationMoved = !existing || existing.zip !== zip || existing.marketplace_id !== marketplaceId;
  return {
    row: {
      company_id: companyId,
      region_code: w.region_code,
      marketplace_id: marketplaceId,
      zip,
      location_code: w.location_code ?? (locationMoved ? 0 : existing?.location_code ?? 0),
      location_coordinate: coordinate,
      language_code: w.language_code === undefined ? existing?.language_code ?? '' : w.language_code ?? '',
      timezone,
      capture_time: captureTime,
      is_active: 1,
      speed: w.speed ?? existing?.speed ?? 'standard',
    },
  };
}

export function registerDeliveryMonitorWriteRegionsTool(registry: ToolRegistry) {
  registry.register({
    name: 'delivery_monitor_write_regions',
    description:
      'Overrides the Amazon Delivery Monitor regions for one company. Consequential: every active region multiplies the daily capture cost of its marketplace. ' +
      `Every region belongs to one Amazon marketplace (${supportedMarketsText()}) and captures only the ASINs the company tracks there, on that marketplace's Amazon site. ` +
      "action='write' adds a region or changes a default one (fields omitted keep the current value; a new region needs marketplace (default US), zip = postal code, timezone and capture_time). " +
      'Location: the postal code is resolved to a DataForSEO location on the next run, or set location_coordinate (lat,lng,200) to post by coordinate. ' +
      "speed sets the daily capture queue for that region: 'standard' ($0.0015 per ASIN per day, ready within ~45 min of capture_time) or 'priority' ($0.003, ready within ~1 min). " +
      "action='deactivate' stops capturing the given region_codes for this company. action='reset' returns the company to the system defaults. " +
      `At most ${MAX_ACTIVE_REGIONS_PER_MARKETPLACE} active regions per marketplace, and every marketplace with tracked ASINs keeps at least one. ` +
      'dry_run defaults to true and returns the resulting regions (of marketplaces in use) and projected monthly cost.',
    isConsequential: true,
    inputSchema,
    outputSchema: { type: 'object', additionalProperties: true },
    execute: async (args, context) => {
      const parsed = inputSchema.parse(args);
      const companyId = parsed.company_id;
      const action = parsed.action ?? 'write';
      const dryRun = parsed.dry_run !== false;
      const writes = parsed.writes ?? [];
      if ((await allowedCompanyIds([companyId], context)).length === 0) {
        return { dry_run: dryRun, action, error: 'Not authorized for this company.' };
      }
      if (action !== 'reset' && writes.length === 0) {
        return { dry_run: dryRun, action, error: `writes array is required for action=${action}.` };
      }

      const [rows, tracked] = await Promise.all([loadRegionRows([companyId]), activeTrackedCounts(companyId)]);
      const current: Effective[] = effectiveRegions(rows, companyId);
      const byCode = new Map(current.map((r) => [r.region_code, r]));
      const defaults = effectiveRegions(rows.filter((r) => r.company_id === 0), 0);
      const version = nowVersion();
      const audit = { updated_at: version, updated_by: context.subject ?? 'unknown', reason: parsed.reason, version };
      const out: Record<string, unknown>[] = [];

      if (action === 'reset') {
        // There is no delete: copy every default into the company scope, and switch off
        // company-only regions. The effective list then equals the defaults.
        const defaultCodes = new Set(defaults.map((d) => d.region_code));
        for (const d of defaults) out.push({ ...d, company_id: companyId, source: undefined, ...audit });
        for (const r of rows) {
          if (r.company_id === companyId && !defaultCodes.has(r.region_code)) out.push({ ...r, is_active: 0, ...audit });
        }
      } else {
        for (const w of writes) {
          const existing = byCode.get(w.region_code);
          if (action === 'deactivate') {
            if (!existing) return { dry_run: dryRun, action, error: `Unknown region_code: ${w.region_code}.` };
            out.push({ ...existing, company_id: companyId, is_active: 0, ...audit });
            continue;
          }
          const built = buildRegionRow(w, existing, companyId);
          if ('error' in built) return { dry_run: dryRun, action, error: built.error };
          out.push({ ...built.row, ...audit });
        }
      }

      const after = new Map<string, Effective>(current.map((r) => [r.region_code, { ...r }]));
      for (const r of out) after.set(String(r.region_code), { ...(after.get(String(r.region_code)) as Effective), ...(r as Effective) });
      const activeAfter = Array.from(after.values()).filter((r) => Number(r.is_active) === 1);
      const activeBefore = current.filter((r) => r.is_active === 1);

      const inUse = new Set([...tracked.keys(), ...out.map((r) => String(r.marketplace_id || US_MARKETPLACE_ID))]);
      for (const marketplaceId of inUse) {
        const label = marketFor(marketplaceId)?.country ?? marketplaceId;
        const n = inMarketplace(activeAfter, marketplaceId).length;
        if (n > MAX_ACTIVE_REGIONS_PER_MARKETPLACE) {
          return { dry_run: dryRun, action, error: `At most ${MAX_ACTIVE_REGIONS_PER_MARKETPLACE} active regions per marketplace (${label} would have ${n}).` };
        }
        if (n === 0 && (tracked.get(marketplaceId) ?? 0) > 0) {
          return {
            dry_run: dryRun,
            action,
            error: `Marketplace ${label} has ${tracked.get(marketplaceId)} tracked ASIN(s) and would have no active region; keep one or deactivate those ASINs first.`,
          };
        }
      }

      const rowsToWrite = out.map((r) => Object.fromEntries(REGION_COLUMNS.map((c) => [c, (r as any)[c]])));
      const costAfter = projectedMonthlyCostByMarket(tracked, activeAfter);
      const result = {
        dry_run: dryRun,
        action,
        regions_after: activeAfter
          .filter((r) => inUse.has(r.marketplace_id || US_MARKETPLACE_ID))
          .map((r) => {
            const target = regionTarget(r);
            return {
              region_code: r.region_code,
              marketplace: target.marketplace,
              se_domain: target.se_domain,
              language_code: target.language_code,
              zip: r.zip,
              location_coordinate: r.location_coordinate || null,
              timezone: r.timezone,
              capture_time: r.capture_time,
              speed: r.speed ?? 'standard',
              location_code: r.location_code || null,
            };
          }),
        active_tracked_asins_by_marketplace: Object.fromEntries(
          Array.from(tracked.entries()).map(([id, n]) => [marketFor(id)?.country ?? id, n]),
        ),
        projected_monthly_cost_usd: costAfter,
        projected_monthly_cost_change_usd: Math.round((costAfter - projectedMonthlyCostByMarket(tracked, activeBefore)) * 100) / 100,
      };
      if (dryRun) return { ...result, message: `Dry run: ${rowsToWrite.length} region row(s) validated. Set dry_run=false to persist.` };
      await insert('analytics.dm_regions', REGION_COLUMNS, rowsToWrite);
      return { ...result, written: rowsToWrite.length };
    },
  });
}
