import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { config } from '../../../../../config';
import type { ToolRegistry } from '../../../../types';
import {
  SPEED_COST_USD,
  type Speed,
  type Tier,
  activeRegions,
  allowedCompanyIds,
  asinSchema,
  companyIdsSql,
  effectiveThresholds,
  insert,
  loadRegionRows,
  loadThresholdRows,
  localParts,
  marketplaceSchema,
  nowVersion,
  query,
  regionCodeSchema,
  regionTarget,
  sqlStringLiteral,
} from '../_common';
import { US_MARKETPLACE_ID, marketFor } from '../_markets';
import { DEFAULT_CUTOFFS, classify, extractOffers, signalFor, type Cutoffs } from '../_parser';

const MAX_ASINS = 50;
/** Live is one synchronous request per ASIN x region; keep a call well inside the MCP timeout. */
export const MAX_LIVE_TASKS = 10;
const SNAPSHOT_COLUMNS = [
  'task_id', 'run_id', 'is_adhoc', 'requested_by_company_id', 'marketplace_id', 'asin', 'location_code', 'zip', 'capture_date',
  'attempt', 'status', 'status_code', 'status_message', 'posted_at', 'completed_at', 'captured_at', 'cost_usd',
  'speed', 'check_url', 'response_json', 'version',
];
const OFFER_COLUMNS = [
  'task_id', 'marketplace_id', 'asin', 'location_code', 'capture_date', 'offer_rank', 'is_main_offer', 'seller_name', 'condition',
  'price', 'currency', 'delivery_date', 'fastest_date_from', 'fastest_date_to', 'delivery_message',
  'delivery_message_raw', 'fastest_delivery_message_raw', 'delivery_price', 'is_prime_eligible', 'inserted_at',
];

/** dm_offers rows for one completed snapshot, so ad-hoc checks keep per-seller detail like scheduled ones. */
export function offerRowsFor(snapshot: Record<string, unknown>, result: unknown, insertedAt: string) {
  return extractOffers(result as Record<string, any>).map((o) => ({
    task_id: snapshot.task_id,
    marketplace_id: snapshot.marketplace_id || US_MARKETPLACE_ID,
    asin: snapshot.asin,
    location_code: snapshot.location_code,
    capture_date: snapshot.capture_date,
    ...o,
    inserted_at: insertedAt,
  }));
}

const SPEED_NOTE: Record<Speed, string> = {
  standard: 'standard queue: results within ~45 minutes',
  priority: 'priority queue: results within ~1 minute',
  live: 'live: results returned in this call',
};

export const inputSchema = z
  .object({
    company_id: z.coerce.number().int().min(1),
    asin: z.array(asinSchema).min(1).max(MAX_ASINS).optional().describe('ASINs to check now (post mode).'),
    marketplace: marketplaceSchema
      .optional()
      .describe("Country code (US, UK, DE, JP, ...) or marketplace id. Default: each ASIN's tracked marketplace(s), else US."),
    region_code: z.array(regionCodeSchema).optional().describe("Default: every active region of the ASIN's marketplace."),
    check_id: z.string().uuid().optional().describe('Collect mode: the check_id a previous call returned.'),
    speed: z
      .enum(['standard', 'priority', 'live'])
      .default('standard')
      .optional()
      .describe(
        "standard ($0.0015 per ASIN per region, collect with check_id within ~45 min), priority ($0.003, collect within ~1 min) " +
          `or live ($0.0033, results returned in this call; at most ${MAX_LIVE_TASKS} ASIN x region tasks).`,
      ),
    reason: z.string().min(5).optional().describe('Required when dry_run=false in post mode.'),
    dry_run: z.boolean().default(true).optional(),
  })
  .strict()
  .refine((v) => Boolean(v.asin) !== Boolean(v.check_id), { message: 'Pass either asin (post a check) or check_id (collect results).' });

type DfsTask = { id?: string; status_code?: number; status_message?: string; cost?: number; result?: any[]; data?: any };

async function dataforseo(method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ tasks?: DfsTask[] }> {
  const { login, password, baseUrl } = config.dataforseo;
  if (!login || !password) throw new Error('DataForSEO is not configured (DATAFORSEO_LOGIN / DATAFORSEO_PASSWORD).');
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      Authorization: `Basic ${Buffer.from(`${login}:${password}`).toString('base64')}`,
      'Content-Type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  const payload = (await response.json()) as { status_code?: number; status_message?: string; tasks?: DfsTask[] };
  if (!response.ok || payload.status_code !== 20000) {
    throw new Error(`DataForSEO ${path} failed: ${payload.status_code ?? response.status} ${payload.status_message ?? ''}`.trim());
  }
  return payload;
}

/** Marketplaces to check each ASIN in: the explicit one, else where the company tracks it (untracked: none, caller uses US). */
async function marketplacesFor(companyId: number, asins: string[], explicit?: string): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (explicit) {
    for (const a of asins) out.set(a, [explicit]);
    return out;
  }
  const rows = await query(
    `SELECT asin, marketplace_id FROM analytics.dm_tracked_asins FINAL\n` +
      `WHERE company_id = ${companyIdsSql([companyId])} AND is_active = 1 AND asin IN (${asins.map(sqlStringLiteral).join(', ')})`,
  );
  for (const r of rows) out.set(String(r.asin), [...(out.get(String(r.asin)) ?? []), String(r.marketplace_id || US_MARKETPLACE_ID)]);
  return out;
}

export function thresholdsFor(rows: Awaited<ReturnType<typeof loadThresholdRows>>, companyId: number) {
  const effective = effectiveThresholds(rows, companyId);
  const cutoffs: Cutoffs = { ...DEFAULT_CUTOFFS };
  const tierSignals: Partial<Record<Tier, string>> = {};
  for (const r of effective) {
    if (r.threshold_key.startsWith('cutoff.')) (cutoffs as any)[r.threshold_key.slice(7)] = Number(r.value);
    if (r.threshold_key.startsWith('tier.')) tierSignals[r.threshold_key.slice(5) as Tier] = r.signal;
  }
  return { cutoffs, tierSignals };
}

export function registerDeliveryMonitorRunCheckTool(registry: ToolRegistry) {
  registry.register({
    name: 'delivery_monitor_run_check',
    description:
      'On-demand Amazon delivery check straight from DataForSEO, outside the daily schedule, in any supported Amazon marketplace. Paid per ASIN per region. Consequential. ' +
      "Each ASIN is checked in the regions of the marketplace it is tracked in (or marketplace=UK etc. for an untracked ASIN; default US), on that marketplace's Amazon site. " +
      "speed: 'standard' ($0.0015, results within ~45 min), 'priority' ($0.003, within ~1 min) or 'live' ($0.0033, results returned in the same call, max 10 ASIN x region tasks). " +
      'Post mode: asin[] (max 50) and optional region_code[]; dry_run defaults to true and returns the task count and cost; dry_run=false runs it. ' +
      'standard / priority return a check_id: call again with check_id to collect tier, signal and delivery message per ASIN x region (pending ones say so). live returns those items directly. ' +
      "Ad-hoc results are stored but never overwrite that day's scheduled signal.",
    isConsequential: true,
    inputSchema,
    outputSchema: { type: 'object', additionalProperties: true },
    execute: async (args, context) => {
      const parsed = inputSchema.parse(args);
      const companyId = parsed.company_id;
      const dryRun = parsed.dry_run !== false;
      if ((await allowedCompanyIds([companyId], context)).length === 0) {
        return { dry_run: dryRun, error: 'Not authorized for this company.' };
      }
      const regionRows = await loadRegionRows([companyId]);
      const regions = activeRegions(regionRows, companyId);

      if (parsed.check_id) return collect(parsed.check_id, companyId, regions);

      const missing = (parsed.region_code ?? []).filter((c) => !regions.some((r) => r.region_code === c));
      if (missing.length > 0) return { dry_run: dryRun, error: `Unknown or inactive region_code(s): ${missing.join(', ')}.` };
      const asins = Array.from(new Set(parsed.asin ?? []));
      const marketsByAsin = await marketplacesFor(companyId, asins, parsed.marketplace);
      const pairs = asins.flatMap((asin) =>
        (marketsByAsin.get(asin) ?? [US_MARKETPLACE_ID]).flatMap((marketplaceId) =>
          regions
            .filter((r) => r.marketplace_id === marketplaceId)
            .filter((r) => !parsed.region_code?.length || parsed.region_code.includes(r.region_code))
            .map((r) => ({ asin, region: r })),
        ),
      );
      const wanted = Array.from(new Map(pairs.map((p) => [p.region.region_code, p.region])).values());
      if (pairs.length === 0) {
        return {
          dry_run: dryRun,
          error: 'No active region matches these ASINs: check marketplace and region_code (regions belong to one marketplace).',
          marketplaces: Object.fromEntries(asins.map((a) => [a, (marketsByAsin.get(a) ?? [US_MARKETPLACE_ID]).map((m) => marketFor(m)?.country ?? m)])),
        };
      }
      const unresolved = wanted.filter((r) => !regionTarget(r).location);
      if (unresolved.length > 0) {
        return {
          dry_run: dryRun,
          error: `Region(s) ${unresolved.map((r) => r.region_code).join(', ')} have no DataForSEO location_code yet; it is resolved on the first scheduled run (or set location_code / location_coordinate with delivery_monitor_write_regions).`,
        };
      }
      const speed: Speed = parsed.speed ?? 'standard';
      const taskCount = pairs.length;
      const summary = {
        dry_run: dryRun,
        speed,
        speed_note: SPEED_NOTE[speed],
        tasks: taskCount,
        regions: wanted.map((r) => r.region_code),
        marketplaces: Array.from(new Set(wanted.map((r) => regionTarget(r).marketplace))),
        cost_usd: Math.round(taskCount * SPEED_COST_USD[speed] * 10000) / 10000,
      };
      if (speed === 'live' && taskCount > MAX_LIVE_TASKS) {
        return {
          ...summary,
          error: `live runs at most ${MAX_LIVE_TASKS} ASIN x region tasks per call (this is ${taskCount}). Use fewer ASINs or regions, or speed=priority.`,
        };
      }
      if (dryRun) return { ...summary, message: 'Dry run: nothing posted. Set dry_run=false (with a reason) to run the check.' };
      if (!parsed.reason) return { ...summary, error: 'reason is required when dry_run=false.' };

      const checkId = randomUUID();
      const now = new Date();
      const bodies = pairs.map(({ asin, region: r }) => {
        const target = regionTarget(r);
        return {
          asin,
          ...target.location,
          language_code: target.language_code,
          se_domain: target.se_domain,
          tag: `dm-adhoc|${companyId}|${r.region_code}|${asin}`,
          ...(speed === 'priority' ? { priority: 2 } : {}),
          _region: r,
        };
      });
      const rows: Record<string, unknown>[] = [];

      if (speed === 'live') {
        const tasks = await Promise.all(
          bodies.map(async ({ _region, ...body }) => {
            try {
              return (await dataforseo('POST', '/v3/merchant/amazon/sellers/live/advanced', [body])).tasks?.[0];
            } catch (error) {
              return { status_code: 0, status_message: error instanceof Error ? error.message : String(error) } as DfsTask;
            }
          }),
        );
        bodies.forEach((b, i) => {
          const t = tasks[i];
          const ok = t?.status_code === 20000;
          const result = ok ? t?.result?.[0] ?? null : null;
          const version = nowVersion();
          rows.push({
            task_id: t?.id || `failed-${randomUUID()}`,
            run_id: checkId,
            is_adhoc: 1,
            requested_by_company_id: companyId,
            marketplace_id: b._region.marketplace_id,
            asin: b.asin,
            location_code: b._region.location_code,
            zip: b._region.zip,
            capture_date: localParts(now, b._region.timezone).date,
            attempt: 1,
            status: ok ? 'ok' : 'failed',
            status_code: t?.status_code ?? 0,
            status_message: String(t?.status_message ?? 'missing from live response').slice(0, 500),
            posted_at: version,
            completed_at: version,
            captured_at: typeof result?.datetime === 'string' ? result.datetime : null,
            cost_usd: Number(t?.cost ?? 0),
            speed,
            check_url: String(result?.check_url ?? ''),
            response_json: result ? JSON.stringify(result) : '',
            version,
          });
        });
        await insert('analytics.dm_snapshots_raw', SNAPSHOT_COLUMNS, rows);
        const collected = await collect(checkId, companyId, regions, rows);
        return {
          ...summary,
          cost_usd: Math.round(rows.reduce((sum, r) => sum + Number(r.cost_usd), 0) * 10000) / 10000,
          ...collected,
        };
      }

      for (let i = 0; i < bodies.length; i += 100) {
        const chunk = bodies.slice(i, i + 100);
        const payload = await dataforseo('POST', '/v3/merchant/amazon/sellers/task_post', chunk.map(({ _region, ...b }) => b));
        const byTag = new Map((payload.tasks ?? []).map((t) => [String(t.data?.tag ?? ''), t]));
        for (const b of chunk) {
          const t = byTag.get(b.tag);
          const ok = t?.status_code === 20100 && t.id;
          const version = nowVersion();
          rows.push({
            task_id: ok ? t!.id : `failed-${randomUUID()}`,
            run_id: checkId,
            is_adhoc: 1,
            requested_by_company_id: companyId,
            marketplace_id: b._region.marketplace_id,
            asin: b.asin,
            location_code: b._region.location_code,
            zip: b._region.zip,
            capture_date: localParts(now, b._region.timezone).date,
            attempt: 1,
            status: ok ? 'posted' : 'failed',
            status_code: t?.status_code ?? 0,
            status_message: String(t?.status_message ?? 'missing from task_post response').slice(0, 500),
            posted_at: version,
            completed_at: null,
            captured_at: null,
            cost_usd: Number(t?.cost ?? 0),
            speed,
            check_url: '',
            response_json: '',
            version,
          });
        }
      }
      await insert('analytics.dm_snapshots_raw', SNAPSHOT_COLUMNS, rows);
      return {
        ...summary,
        check_id: checkId,
        posted: rows.filter((r) => r.status === 'posted').length,
        failed: rows.filter((r) => r.status === 'failed').length,
        message:
          speed === 'priority'
            ? `Posted to the priority queue. Call delivery_monitor_run_check with check_id=${checkId} in about a minute to collect results.`
            : `Posted to the standard queue. Call delivery_monitor_run_check with check_id=${checkId} to collect results; most finish within minutes, some take up to ~45.`,
      };
    },
  });
}

async function collect(
  checkId: string,
  companyId: number,
  regions: ReturnType<typeof activeRegions>,
  justWritten?: Record<string, unknown>[],
) {
  // Live checks pass the rows they just wrote, so the result does not wait on a read-back.
  const snapshots =
    justWritten ??
    (await query(
      `SELECT * FROM analytics.dm_snapshots_raw FINAL\n` +
        `WHERE run_id = ${sqlStringLiteral(checkId)} AND is_adhoc = 1 AND requested_by_company_id = ${companyIdsSql([companyId])}\n` +
        `  AND capture_date >= today() - 7`,
    ));
  if (snapshots.length === 0) return { check_id: checkId, error: 'Unknown check_id for this company (checks are kept 7 days for collection).' };

  const thresholds = thresholdsFor(await loadThresholdRows([companyId]), companyId);
  const sellers = await query(
    `SELECT marketplace_id, asin, expected_seller FROM analytics.dm_tracked_asins FINAL WHERE company_id = ${companyIdsSql([companyId])} AND is_active = 1`,
  );
  const expectedSeller = new Map(sellers.map((s) => [`${s.marketplace_id || US_MARKETPLACE_ID}|${s.asin}`, String(s.expected_seller ?? '')]));
  const regionByZip = new Map(regions.map((r) => [`${r.marketplace_id}|${r.zip}`, r]));
  const marketOf = (s: Record<string, unknown>) => String(s.marketplace_id || US_MARKETPLACE_ID);
  const updates: Record<string, unknown>[] = [];
  const offers: Record<string, unknown>[] = [];
  const items = [];

  for (const s of snapshots) {
    let status = String(s.status);
    let result: any = s.response_json ? JSON.parse(String(s.response_json)) : null;
    if (status === 'posted') {
      const task = (await dataforseo('GET', `/v3/merchant/amazon/sellers/task_get/advanced/${encodeURIComponent(String(s.task_id))}`)).tasks?.[0];
      const code = Number(task?.status_code ?? 0);
      if (code === 40601 || code === 40602) {
        items.push({
          asin: s.asin,
          marketplace: marketFor(marketOf(s))?.country ?? marketOf(s),
          region_code: regionByZip.get(`${marketOf(s)}|${s.zip}`)?.region_code ?? s.zip,
          status: 'pending',
        });
        continue;
      }
      result = code === 20000 ? task?.result?.[0] ?? null : null;
      status = code === 20000 ? 'ok' : 'failed';
      const version = nowVersion();
      updates.push({
        ...Object.fromEntries(SNAPSHOT_COLUMNS.map((c) => [c, s[c]])),
        status,
        status_code: code,
        status_message: String(task?.status_message ?? '').slice(0, 500),
        completed_at: version,
        captured_at: typeof result?.datetime === 'string' ? result.datetime : null,
        check_url: String(result?.check_url ?? ''),
        response_json: result ? JSON.stringify(result) : '',
        version,
      });
      if (result) offers.push(...offerRowsFor(s, result, version));
    } else if (justWritten && status === 'ok' && result) {
      offers.push(...offerRowsFor(s, result, String(s.version)));
    }
    const region = regionByZip.get(`${marketOf(s)}|${s.zip}`);
    const c = classify(result, String(s.capture_date), {
      cutoffs: thresholds.cutoffs,
      expectedSeller: expectedSeller.get(`${marketOf(s)}|${s.asin}`) ?? '',
      taskOk: status === 'ok',
      language: region ? regionTarget(region).language_code : marketFor(marketOf(s))?.language_code,
    });
    items.push({
      asin: s.asin,
      marketplace: marketFor(marketOf(s))?.country ?? marketOf(s),
      region_code: region?.region_code ?? s.zip,
      capture_date: s.capture_date,
      status,
      tier: c.tier,
      signal: signalFor(c.tier, thresholds.tierSignals),
      days_to_delivery_fastest: c.days_to_delivery_fastest,
      days_to_delivery_standard: c.days_to_delivery_standard,
      delivery_message: c.delivery_message,
      delivery_message_raw: c.delivery_message_raw,
      fastest_delivery_message_raw: c.fastest_delivery_message_raw,
      buybox_seller: c.buybox_seller,
      is_expected_seller: c.is_expected_seller,
      buybox_price: c.buybox_price,
      offer_count: c.offer_count,
      captured_at: c.captured_at,
      check_url: c.check_url,
    });
  }
  await insert('analytics.dm_snapshots_raw', SNAPSHOT_COLUMNS, updates);
  await insert('analytics.dm_offers', OFFER_COLUMNS, offers);
  const pending = items.filter((i) => i.status === 'pending').length;
  return {
    check_id: checkId,
    complete: pending === 0,
    pending,
    items,
    ...(pending > 0 ? { message: `${pending} task(s) still running; call again in a minute or two.` } : {}),
  };
}
