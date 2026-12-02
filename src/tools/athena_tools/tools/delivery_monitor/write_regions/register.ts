import { z } from 'zod';
import type { ToolRegistry } from '../../../../types';
import {
  REGION_COLUMNS,
  activeTrackedCount,
  allowedCompanyIds,
  effectiveRegions,
  insert,
  isValidTimeZone,
  loadRegionRows,
  nowVersion,
  SCHEDULE_SPEEDS,
  projectedMonthlyCost,
  regionCodeSchema,
} from '../_common';

const MAX_ACTIVE_REGIONS = 10;

const writeItemSchema = z
  .object({
    region_code: regionCodeSchema,
    zip: z.string().regex(/^\d{5}$/, 'US 5-digit ZIP').optional(),
    timezone: z.string().min(3).max(64).optional().describe('IANA name, e.g. America/Denver.'),
    capture_time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'HH:MM, 24h').optional().describe('Local time; the worker runs hourly, so the capture happens during this hour.'),
    location_code: z.number().int().min(1).optional().describe('DataForSEO location_code. Omit to resolve from the ZIP on the next run.'),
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

export function registerDeliveryMonitorWriteRegionsTool(registry: ToolRegistry) {
  registry.register({
    name: 'delivery_monitor_write_regions',
    description:
      "Overrides the Amazon Delivery Monitor regions for one company. Consequential: every active region multiplies the daily capture cost. " +
      "action='write' adds a region or changes a default one (fields omitted keep the current value; a new region needs zip, timezone and capture_time). " +
      "speed sets the daily capture queue for that region: 'standard' ($0.0015 per ASIN per day, ready within ~45 min of capture_time) or 'priority' ($0.003, ready within ~1 min). " +
      "action='deactivate' stops capturing the given region_codes for this company. action='reset' returns the company to the system defaults. " +
      'dry_run defaults to true and returns the resulting region list and projected monthly cost.',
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

      const rows = await loadRegionRows([companyId]);
      const current = effectiveRegions(rows, companyId);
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
          const zip = w.zip ?? existing?.zip;
          const timezone = w.timezone ?? existing?.timezone;
          const captureTime = w.capture_time ?? existing?.capture_time;
          if (!zip || !timezone || !captureTime) {
            return { dry_run: dryRun, action, error: `New region ${w.region_code} needs zip, timezone and capture_time.` };
          }
          if (!isValidTimeZone(timezone)) return { dry_run: dryRun, action, error: `Unknown timezone: ${timezone}.` };
          const zipChanged = existing ? existing.zip !== zip : true;
          out.push({
            company_id: companyId,
            region_code: w.region_code,
            zip,
            location_code: w.location_code ?? (zipChanged ? 0 : existing?.location_code ?? 0),
            timezone,
            capture_time: captureTime,
            is_active: 1,
            speed: w.speed ?? existing?.speed ?? 'standard',
            ...audit,
          });
        }
      }

      const after = new Map(current.map((r) => [r.region_code, { ...r }]));
      for (const r of out) after.set(String(r.region_code), { ...(after.get(String(r.region_code)) as any), ...r });
      const activeAfter = Array.from(after.values()).filter((r: any) => Number(r.is_active) === 1);
      if (activeAfter.length === 0) return { dry_run: dryRun, action, error: 'A company needs at least one active region.' };
      if (activeAfter.length > MAX_ACTIVE_REGIONS) {
        return { dry_run: dryRun, action, error: `At most ${MAX_ACTIVE_REGIONS} active regions per company.` };
      }

      const tracked = await activeTrackedCount(companyId);
      const rowsToWrite = out.map((r) => Object.fromEntries(REGION_COLUMNS.map((c) => [c, (r as any)[c]])));
      const result = {
        dry_run: dryRun,
        action,
        regions_after: activeAfter.map((r: any) => ({
          region_code: r.region_code,
          zip: r.zip,
          timezone: r.timezone,
          capture_time: r.capture_time,
          speed: r.speed ?? 'standard',
          location_code: r.location_code || null,
        })),
        active_tracked_asins: tracked,
        projected_monthly_cost_usd: projectedMonthlyCost(tracked, activeAfter as Array<{ speed?: string }>),
        projected_monthly_cost_change_usd:
          Math.round(
            (projectedMonthlyCost(tracked, activeAfter as Array<{ speed?: string }>) -
              projectedMonthlyCost(tracked, current.filter((r) => r.is_active === 1))) *
              100,
          ) / 100,
      };
      if (dryRun) return { ...result, message: `Dry run: ${rowsToWrite.length} region row(s) validated. Set dry_run=false to persist.` };
      await insert('analytics.dm_regions', REGION_COLUMNS, rowsToWrite);
      return { ...result, written: rowsToWrite.length };
    },
  });
}
