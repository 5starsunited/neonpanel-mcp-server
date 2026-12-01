import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { config } from '../../../../../config';
import type { ToolRegistry } from '../../../../types';
import {
  TASK_COST_USD,
  type Tier,
  activeRegions,
  activeTrackedCount,
  allowedCompanyIds,
  asinSchema,
  companyIdsSql,
  derivedMonthlyBudget,
  effectiveThresholds,
  insert,
  loadRegionRows,
  loadSettings,
  loadThresholdRows,
  localParts,
  monthToDateSpend,
  nowVersion,
  query,
  regionCodeSchema,
  sqlStringLiteral,
} from '../_common';
import { DEFAULT_CUTOFFS, classify, signalFor, type Cutoffs } from '../_parser';

const MAX_ASINS = 50;
const SNAPSHOT_COLUMNS = [
  'task_id', 'run_id', 'is_adhoc', 'requested_by_company_id', 'asin', 'location_code', 'zip', 'capture_date',
  'attempt', 'status', 'status_code', 'status_message', 'posted_at', 'completed_at', 'captured_at', 'cost_usd',
  'check_url', 'response_json', 'version',
];

export const inputSchema = z
  .object({
    company_id: z.coerce.number().int().min(1),
    asin: z.array(asinSchema).min(1).max(MAX_ASINS).optional().describe('ASINs to check now (post mode).'),
    region_code: z.array(regionCodeSchema).optional().describe('Default: every active region of the company.'),
    check_id: z.string().uuid().optional().describe('Collect mode: the check_id a previous call returned.'),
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

function thresholdsFor(rows: Awaited<ReturnType<typeof loadThresholdRows>>, companyId: number) {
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
      'On-demand Amazon delivery check outside the daily schedule (paid: ~$0.0015 per ASIN per region). Consequential. ' +
      'Post mode: asin[] (max 50) and optional region_code[]; dry_run defaults to true and returns the task count and cost; dry_run=false posts and returns a check_id. ' +
      'Collect mode: call again with check_id after 1-10 minutes to get tier, signal and delivery message per ASIN x region (pending ones say so). ' +
      "Ad-hoc results are stored but never overwrite that day's scheduled signal. Refused when it would exceed the company's monthly budget.",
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

      const wanted = parsed.region_code?.length ? regions.filter((r) => parsed.region_code!.includes(r.region_code)) : regions;
      const missing = (parsed.region_code ?? []).filter((c) => !regions.some((r) => r.region_code === c));
      if (missing.length > 0) return { dry_run: dryRun, error: `Unknown or inactive region_code(s): ${missing.join(', ')}.` };
      const unresolved = wanted.filter((r) => !r.location_code);
      if (unresolved.length > 0) {
        return {
          dry_run: dryRun,
          error: `Region(s) ${unresolved.map((r) => r.region_code).join(', ')} have no DataForSEO location_code yet; it is resolved on the first scheduled run (or set it with delivery_monitor_write_regions).`,
        };
      }
      const asins = Array.from(new Set(parsed.asin ?? []));
      const taskCount = asins.length * wanted.length;
      const cost = Math.round(taskCount * TASK_COST_USD * 10000) / 10000;

      const [settings, tracked, spend] = await Promise.all([
        loadSettings(companyId),
        activeTrackedCount(companyId),
        monthToDateSpend([companyId]),
      ]);
      const budget = settings.monthly_budget_usd ?? derivedMonthlyBudget(Math.max(tracked, 1), regions.length);
      const mtd = spend.get(companyId) ?? 0;
      const summary = {
        dry_run: dryRun,
        tasks: taskCount,
        regions: wanted.map((r) => r.region_code),
        cost_usd: cost,
        month_to_date_spend_usd: Math.round(mtd * 10000) / 10000,
        monthly_budget_usd: Math.round(budget * 100) / 100,
      };
      if (mtd + cost > budget) return { ...summary, error: 'This check would exceed the monthly budget.' };
      if (dryRun) return { ...summary, message: 'Dry run: nothing posted. Set dry_run=false (with a reason) to run the check.' };
      if (!parsed.reason) return { ...summary, error: 'reason is required when dry_run=false.' };

      const checkId = randomUUID();
      const now = new Date();
      const bodies = wanted.flatMap((r) =>
        asins.map((asin) => ({
          asin,
          location_code: r.location_code,
          language_code: 'en_US',
          tag: `dm-adhoc|${companyId}|${r.region_code}|${asin}`,
          _region: r,
        })),
      );
      const rows: Record<string, unknown>[] = [];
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
            asin: b.asin,
            location_code: b.location_code,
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
        message: `Posted. Call delivery_monitor_run_check with check_id=${checkId} in 1-10 minutes to collect results.`,
      };
    },
  });
}

async function collect(checkId: string, companyId: number, regions: ReturnType<typeof activeRegions>) {
  const snapshots = await query(
    `SELECT * FROM analytics.dm_snapshots_raw FINAL\n` +
      `WHERE run_id = ${sqlStringLiteral(checkId)} AND is_adhoc = 1 AND requested_by_company_id = ${companyIdsSql([companyId])}\n` +
      `  AND capture_date >= today() - 7`,
  );
  if (snapshots.length === 0) return { check_id: checkId, error: 'Unknown check_id for this company (checks are kept 7 days for collection).' };

  const thresholds = thresholdsFor(await loadThresholdRows([companyId]), companyId);
  const sellers = await query(
    `SELECT asin, expected_seller FROM analytics.dm_tracked_asins FINAL WHERE company_id = ${companyIdsSql([companyId])} AND is_active = 1`,
  );
  const expectedSeller = new Map(sellers.map((s) => [String(s.asin), String(s.expected_seller ?? '')]));
  const regionByZip = new Map(regions.map((r) => [r.zip, r.region_code]));
  const updates: Record<string, unknown>[] = [];
  const items = [];

  for (const s of snapshots) {
    let status = String(s.status);
    let result: any = s.response_json ? JSON.parse(String(s.response_json)) : null;
    if (status === 'posted') {
      const task = (await dataforseo('GET', `/v3/merchant/amazon/sellers/task_get/advanced/${encodeURIComponent(String(s.task_id))}`)).tasks?.[0];
      const code = Number(task?.status_code ?? 0);
      if (code === 40601 || code === 40602) {
        items.push({ asin: s.asin, region_code: regionByZip.get(String(s.zip)) ?? s.zip, status: 'pending' });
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
    }
    const c = classify(result, String(s.capture_date), {
      cutoffs: thresholds.cutoffs,
      expectedSeller: expectedSeller.get(String(s.asin)) ?? '',
      taskOk: status === 'ok',
    });
    items.push({
      asin: s.asin,
      region_code: regionByZip.get(String(s.zip)) ?? s.zip,
      capture_date: s.capture_date,
      status,
      tier: c.tier,
      signal: signalFor(c.tier, thresholds.tierSignals),
      days_to_delivery_fastest: c.days_to_delivery_fastest,
      days_to_delivery_standard: c.days_to_delivery_standard,
      delivery_message: c.delivery_message,
      buybox_seller: c.buybox_seller,
      is_expected_seller: c.is_expected_seller,
      buybox_price: c.buybox_price,
      offer_count: c.offer_count,
      captured_at: c.captured_at,
      check_url: c.check_url,
    });
  }
  await insert('analytics.dm_snapshots_raw', SNAPSHOT_COLUMNS, updates);
  const pending = items.filter((i) => i.status === 'pending').length;
  return {
    check_id: checkId,
    complete: pending === 0,
    pending,
    items,
    ...(pending > 0 ? { message: `${pending} task(s) still running; call again in a minute or two.` } : {}),
  };
}
