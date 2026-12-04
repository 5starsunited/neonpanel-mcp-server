import {
  downloadSourceImage,
  isAllowedImageUrl,
  isPlaceholderImageUrl,
  makeThumbnail,
  thumbnailCacheKey,
  type ThumbnailSize,
} from './image';
import type { ThumbnailStore } from './store';

export type ThumbnailItemRequest =
  | { asin: string; marketplace?: string }
  | { inventory_id: number };

/** One row of the company's latest inventory planning snapshot. */
export type SnapshotImageRow = {
  child_asin?: string | null;
  country_code?: string | null;
  inventory_id?: number | string | null;
  asin_img_path?: string | null;
};

export type ThumbnailStatus = 'ok' | 'not_found' | 'error';
export type ThumbnailSource = 'neonpanel' | 'cache';

export type ThumbnailResult = {
  key: ThumbnailItemRequest;
  status: ThumbnailStatus;
  source?: ThumbnailSource;
  mime?: 'image/jpeg';
  data?: string;
  image_url?: string;
  updated_at?: string;
  message?: string;
};

export type ThumbnailDeps = {
  store: ThumbnailStore;
  /** Downloads and resizes; injectable for tests. */
  render?: (imageUrl: string, size: ThumbnailSize) => Promise<Buffer>;
  concurrency?: number;
};

function usableUrl(raw: string | null | undefined): string | null {
  const url = (raw ?? '').trim();
  if (!url || isPlaceholderImageUrl(url)) return null;
  return url;
}

/**
 * Picks the image URL for one requested item from the company's snapshot rows.
 * An ASIN prefers the requested marketplace and falls back to any marketplace the
 * company sells it in (Amazon uses the same main image across marketplaces in
 * nearly all cases). Placeholder images count as "no image".
 */
export function pickImageUrl(item: ThumbnailItemRequest, rows: SnapshotImageRow[]): {
  found: boolean;
  url: string | null;
} {
  let matches: SnapshotImageRow[];
  if ('inventory_id' in item) {
    matches = rows.filter((r) => Number(r.inventory_id) === item.inventory_id);
  } else {
    const asin = item.asin.toUpperCase();
    const all = rows.filter((r) => (r.child_asin ?? '').toUpperCase() === asin);
    const market = item.marketplace?.toUpperCase();
    const inMarket = market ? all.filter((r) => (r.country_code ?? '').toUpperCase() === market) : [];
    const inMarketUrl = inMarket.map((r) => usableUrl(r.asin_img_path)).find(Boolean);
    if (inMarketUrl) return { found: true, url: inMarketUrl };
    matches = all;
  }
  const url = matches.map((r) => usableUrl(r.asin_img_path)).find(Boolean) ?? null;
  return { found: matches.length > 0, url };
}

async function defaultRender(imageUrl: string, size: ThumbnailSize): Promise<Buffer> {
  const source = await downloadSourceImage(imageUrl, size);
  return makeThumbnail(source, size);
}

/** Runs tasks with at most `limit` in flight. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return out;
}

type UrlOutcome =
  | { ok: true; bytes: Buffer; updatedAt: string; source: ThumbnailSource }
  | { ok: false; message: string };

/**
 * Resolves every requested item to a thumbnail. Results are in input order, and a
 * problem with one item never fails the others. Items that share an image URL share
 * one cache lookup and one download.
 */
export async function resolveThumbnails(
  items: ThumbnailItemRequest[],
  rows: SnapshotImageRow[],
  size: ThumbnailSize,
  deps: ThumbnailDeps,
): Promise<ThumbnailResult[]> {
  const render = deps.render ?? defaultRender;
  const picks = items.map((item) => pickImageUrl(item, rows));

  const uniqueUrls = Array.from(
    new Set(picks.map((p) => p.url).filter((u): u is string => !!u && isAllowedImageUrl(u))),
  );

  const outcomes = new Map<string, UrlOutcome>();
  await mapLimit(uniqueUrls, deps.concurrency ?? 8, async (url) => {
    const key = thumbnailCacheKey(url, size);
    try {
      const cached = await deps.store.get(key);
      if (cached) {
        outcomes.set(url, { ok: true, bytes: cached.bytes, updatedAt: cached.updatedAt, source: 'cache' });
        return;
      }
      const bytes = await render(url, size);
      const stored = await deps.store.put(key, bytes, url);
      outcomes.set(url, { ok: true, bytes, updatedAt: stored.updatedAt, source: 'neonpanel' });
    } catch (error) {
      outcomes.set(url, { ok: false, message: error instanceof Error ? error.message : String(error) });
    }
  });

  return items.map((item, i): ThumbnailResult => {
    const pick = picks[i];
    if (!pick.found) {
      return { key: item, status: 'not_found', message: 'Item is not in this company’s catalog.' };
    }
    if (!pick.url) {
      return { key: item, status: 'not_found', message: 'NeonPanel has no image for this item.' };
    }
    if (!isAllowedImageUrl(pick.url)) {
      return { key: item, status: 'error', image_url: pick.url, message: 'Image host is not allowed.' };
    }
    const outcome = outcomes.get(pick.url);
    if (!outcome || !outcome.ok) {
      return {
        key: item,
        status: 'error',
        image_url: pick.url,
        message: outcome?.message ?? 'Thumbnail could not be made.',
      };
    }
    return {
      key: item,
      status: 'ok',
      source: outcome.source,
      mime: 'image/jpeg',
      data: outcome.bytes.toString('base64'),
      image_url: pick.url,
      updated_at: outcome.updatedAt,
    };
  });
}

/** Short text for the MCP text block, so image bytes never reach a chat transcript. */
export function summarizeThumbnailResult(result: { items?: ThumbnailResult[]; size?: number }): string {
  const items = result.items ?? [];
  const counts: Record<string, number> = {};
  for (const item of items) counts[item.status] = (counts[item.status] ?? 0) + 1;
  const parts = Object.entries(counts).map(([status, n]) => `${n} ${status}`);
  return (
    `${items.length} thumbnail(s) at ${result.size ?? '?'} px: ${parts.join(', ') || 'none'}. ` +
    'Image bytes are in structuredContent (items[].data, base64 JPEG) for pages to render as data: URIs; ' +
    'they are omitted here because they are not useful in a chat reply.'
  );
}
