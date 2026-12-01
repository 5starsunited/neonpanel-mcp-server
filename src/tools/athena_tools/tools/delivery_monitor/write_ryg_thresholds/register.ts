import { z } from 'zod';
import type { ToolRegistry } from '../../../../types';
import {
  CUTOFF_KEYS,
  TIERS,
  allowedCompanyIds,
  effectiveThresholds,
  insert,
  loadThresholdRows,
  nowVersion,
} from '../_common';

const COLUMNS = ['company_id', 'threshold_key', 'signal', 'value', 'is_active', 'updated_at', 'updated_by', 'reason', 'version'];

const writeItemSchema = z.union([
  z
    .object({
      tier: z.enum(TIERS),
      signal: z.enum(['green', 'yellow', 'red', 'grey']),
    })
    .strict(),
  z
    .object({
      cutoff: z.enum(CUTOFF_KEYS),
      days: z.number().int().min(0).max(30),
    })
    .strict(),
]);

export const inputSchema = z
  .object({
    company_id: z.coerce.number().int().min(1),
    reason: z.string().min(5),
    action: z.enum(['write', 'reset']).default('write').optional(),
    dry_run: z.boolean().default(true).optional(),
    writes: z.array(writeItemSchema).min(1).max(20).optional(),
  })
  .strict();

/** Validates the merged cut-offs and returns an error message, or null. */
export function validateCutoffs(cutoffs: Record<string, number>): string | null {
  const one = cutoffs.one_day_max_days;
  const two = cutoffs.two_day_max_days;
  const std = cutoffs.standard_max_days;
  if (!(one >= 1 && one <= two && two <= std)) {
    return `Cut-offs must satisfy 1 <= one_day_max_days <= two_day_max_days <= standard_max_days (got ${one}/${two}/${std}).`;
  }
  return null;
}

export function registerDeliveryMonitorWriteRygThresholdsTool(registry: ToolRegistry) {
  registry.register({
    name: 'delivery_monitor_write_ryg_thresholds',
    description:
      "Overrides the Amazon Delivery Monitor tier colours or day cut-offs for one company, e.g. treat 3-day delivery as Green for oversized items: " +
      "writes=[{cutoff:'two_day_max_days', days:3}, {tier:'TWO_DAY', signal:'green'}]. UNKNOWN can never be red. " +
      "action='reset' returns the company to the system defaults. Changes apply from the next signal build; raw data is not touched. dry_run defaults to true.",
    isConsequential: true,
    inputSchema,
    outputSchema: { type: 'object', additionalProperties: true },
    execute: async (args, context) => {
      const parsed = inputSchema.parse(args);
      const companyId = parsed.company_id;
      const action = parsed.action ?? 'write';
      const dryRun = parsed.dry_run !== false;
      if ((await allowedCompanyIds([companyId], context)).length === 0) {
        return { dry_run: dryRun, action, error: 'Not authorized for this company.' };
      }
      const rows = await loadThresholdRows([companyId]);
      const version = nowVersion();
      const audit = { updated_at: version, updated_by: context.subject ?? 'unknown', reason: parsed.reason, version };

      let out: Record<string, unknown>[];
      if (action === 'reset') {
        // Deactivated company rows fall back to the company_id 0 defaults.
        out = rows
          .filter((r) => r.company_id === companyId)
          .map((r) => ({ company_id: companyId, threshold_key: r.threshold_key, signal: r.signal, value: r.value, is_active: 0, ...audit }));
      } else {
        const writes = parsed.writes ?? [];
        if (writes.length === 0) return { dry_run: dryRun, action, error: 'writes array is required for action=write.' };
        if (writes.some((w) => 'tier' in w && w.tier === 'UNKNOWN' && w.signal === 'red')) {
          return { dry_run: dryRun, action, error: 'UNKNOWN (failed capture) can never be red.' };
        }
        out = writes.map((w) => {
          if ('tier' in w) {
            return { company_id: companyId, threshold_key: `tier.${w.tier}`, signal: w.signal, value: 0, is_active: 1, ...audit };
          }
          return { company_id: companyId, threshold_key: `cutoff.${w.cutoff}`, signal: '', value: w.days, is_active: 1, ...audit };
        });
      }

      const merged = new Map(effectiveThresholds(rows, companyId).map((r) => [r.threshold_key, { ...r }]));
      for (const r of out) {
        const key = String(r.threshold_key);
        if (Number(r.is_active) === 1) merged.set(key, { ...(merged.get(key) as any), ...r, source: 'company' });
        else {
          const def = effectiveThresholds(rows.filter((x) => x.company_id === 0), 0).find((d) => d.threshold_key === key);
          if (def) merged.set(key, def);
        }
      }
      const cutoffs = Object.fromEntries(
        Array.from(merged.values())
          .filter((r) => r.threshold_key.startsWith('cutoff.'))
          .map((r) => [r.threshold_key.slice(7), Number(r.value)]),
      );
      const cutoffError = validateCutoffs(cutoffs);
      if (cutoffError) return { dry_run: dryRun, action, error: cutoffError };

      const result = {
        dry_run: dryRun,
        action,
        effective_after: {
          tier_signals: Object.fromEntries(
            Array.from(merged.values()).filter((r) => r.threshold_key.startsWith('tier.')).map((r) => [r.threshold_key.slice(5), r.signal]),
          ),
          cutoffs,
        },
      };
      if (dryRun) return { ...result, message: `Dry run: ${out.length} row(s) validated. Set dry_run=false to persist.` };
      await insert('analytics.dm_thresholds', COLUMNS, out);
      return { ...result, written: out.length, message: 'Saved. Signals use the new rules from the next build.' };
    },
  });
}
