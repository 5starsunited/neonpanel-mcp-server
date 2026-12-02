import { z } from 'zod';
import type { ToolRegistry } from '../../../../types';
import { allowedCompanyIds, effectiveRegions, loadRegionRows, localParts, nextCaptureDate, notAuthorized } from '../_common';

export const inputSchema = z
  .object({
    company_ids: z.array(z.coerce.number().int().min(1)).min(1),
    include_inactive: z.boolean().default(false).optional(),
  })
  .strict();

export function registerDeliveryMonitorListRegionsTool(registry: ToolRegistry) {
  registry.register({
    name: 'delivery_monitor_list_regions',
    description:
      "Lists the regions the Amazon Delivery Monitor captures for each company: region_code, ZIP, DataForSEO location_code, IANA timezone, local capture_time and speed ('standard' = results within ~45 min, $0.0015 per ASIN; 'priority' = within ~1 min, $0.003). " +
      "source='default' rows are the system defaults (EAST 10001, CENTRAL 60601, WEST 90210 at 10:00 local); source='company' rows are the company's overrides. " +
      'Also returns each region\'s local time now and its next capture date.',
    isConsequential: false,
    inputSchema,
    outputSchema: { type: 'object', additionalProperties: true },
    execute: async (args, context) => {
      const parsed = inputSchema.parse(args);
      const companyIds = await allowedCompanyIds(parsed.company_ids, context);
      if (companyIds.length === 0) return notAuthorized({ items: [] });
      const rows = await loadRegionRows(companyIds);
      const now = new Date();
      const items = companyIds.flatMap((companyId) =>
        effectiveRegions(rows, companyId)
          .filter((r) => parsed.include_inactive || r.is_active === 1)
          .map((r) => {
            const local = localParts(now, r.timezone);
            return {
              company_id: companyId,
              region_code: r.region_code,
              zip: r.zip,
              location_code: r.location_code || null,
              timezone: r.timezone,
              capture_time: r.capture_time,
              is_active: r.is_active === 1,
              speed: r.speed,
              source: r.source,
              local_date_now: local.date,
              local_time_now: `${String(Math.floor(local.minutes / 60)).padStart(2, '0')}:${String(local.minutes % 60).padStart(2, '0')}`,
              next_capture_date: r.is_active === 1 ? nextCaptureDate(r, now) : null,
            };
          }),
      );
      return { items };
    },
  });
}
