import { z } from 'zod';
import type { ToolRegistry } from '../../../../types';
import {
  allowedCompanyIds,
  effectiveRegions,
  loadRegionRows,
  localParts,
  marketplaceSchema,
  nextCaptureDate,
  notAuthorized,
  regionTarget,
  trackedMarketplaces,
} from '../_common';

export const inputSchema = z
  .object({
    company_ids: z.array(z.coerce.number().int().min(1)).min(1),
    include_inactive: z.boolean().default(false).optional(),
    marketplace: z.array(marketplaceSchema).optional().describe('Country codes (US, UK, DE, JP, ...) or marketplace ids. Default: every marketplace.'),
  })
  .strict();

export function registerDeliveryMonitorListRegionsTool(registry: ToolRegistry) {
  registry.register({
    name: 'delivery_monitor_list_regions',
    description:
      "Lists the Amazon Delivery Monitor regions per company: region_code, marketplace (with its Amazon site and language), postal code (zip), DataForSEO location_code or location_coordinate, IANA timezone, local capture_time and speed ('standard' = results within ~45 min, $0.0015 per ASIN; 'priority' = within ~1 min, $0.003). " +
      "source='default' rows are the system defaults (US: EAST 10001, CENTRAL 60601, WEST 90210; one or two metros in every other marketplace, e.g. UK_LONDON, DE_BERLIN, JP_TOKYO; all 10:00 local); source='company' rows are the company's overrides. " +
      'in_use=true when the company tracks ASINs in that marketplace: only those regions are captured and cost anything. ' +
      'Also returns each region\'s local time now and its next capture date.',
    isConsequential: false,
    inputSchema,
    outputSchema: { type: 'object', additionalProperties: true },
    execute: async (args, context) => {
      const parsed = inputSchema.parse(args);
      const companyIds = await allowedCompanyIds(parsed.company_ids, context);
      if (companyIds.length === 0) return notAuthorized({ items: [] });
      const [rows, tracked] = await Promise.all([loadRegionRows(companyIds), trackedMarketplaces(companyIds)]);
      const now = new Date();
      const items = companyIds.flatMap((companyId) =>
        effectiveRegions(rows, companyId)
          .filter((r) => parsed.include_inactive || r.is_active === 1)
          .filter((r) => !parsed.marketplace?.length || parsed.marketplace.includes(r.marketplace_id))
          .map((r) => {
            const local = localParts(now, r.timezone);
            const target = regionTarget(r);
            return {
              company_id: companyId,
              region_code: r.region_code,
              marketplace: target.marketplace,
              marketplace_id: r.marketplace_id,
              se_domain: target.se_domain,
              language_code: target.language_code,
              in_use: tracked.get(companyId)?.has(r.marketplace_id) ?? false,
              zip: r.zip,
              location_code: r.location_code || null,
              location_coordinate: r.location_coordinate || null,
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
