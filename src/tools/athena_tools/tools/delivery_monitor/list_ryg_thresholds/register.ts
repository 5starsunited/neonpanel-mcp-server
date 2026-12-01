import { z } from 'zod';
import type { ToolRegistry } from '../../../../types';
import { allowedCompanyIds, effectiveThresholds, loadThresholdRows, notAuthorized } from '../_common';

export const inputSchema = z.object({ company_ids: z.array(z.coerce.number().int().min(1)).min(1) }).strict();

export function registerDeliveryMonitorListRygThresholdsTool(registry: ToolRegistry) {
  registry.register({
    name: 'delivery_monitor_list_ryg_thresholds',
    description:
      'Lists the Amazon Delivery Monitor tier rules per company: the colour of each delivery tier ' +
      '(SAME_DAY, ONE_DAY, TWO_DAY, STANDARD, SLOW, BACKORDER, NO_BUYBOX, OUT_OF_STOCK, UNKNOWN) and the day cut-offs ' +
      '(one_day_max_days, two_day_max_days, standard_max_days; defaults 1 / 2 / 5). ' +
      "source='default' is the system default, source='company' an override.",
    isConsequential: false,
    inputSchema,
    outputSchema: { type: 'object', additionalProperties: true },
    execute: async (args, context) => {
      const parsed = inputSchema.parse(args);
      const companyIds = await allowedCompanyIds(parsed.company_ids, context);
      if (companyIds.length === 0) return notAuthorized({ items: [] });
      const rows = await loadThresholdRows(companyIds);
      return {
        items: companyIds.map((companyId) => {
          const effective = effectiveThresholds(rows, companyId);
          return {
            company_id: companyId,
            tier_signals: effective
              .filter((r) => r.threshold_key.startsWith('tier.'))
              .map((r) => ({ tier: r.threshold_key.slice(5), signal: r.signal, source: r.source })),
            cutoffs: effective
              .filter((r) => r.threshold_key.startsWith('cutoff.'))
              .map((r) => ({ cutoff: r.threshold_key.slice(7), days: r.value, source: r.source })),
          };
        }),
      };
    },
  });
}
