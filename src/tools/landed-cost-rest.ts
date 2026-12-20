/**
 * Client-side helpers for cogs_get_inventory_landed_cost (NeonPanel REST
 * GET /companies/{uuid}/inventory-items/{id}/landed-cost).
 *
 * The API returns batches oldest first, with no sort, no summary mode and a null batch.date on
 * FbaInboundShipment batches. Until the API grows those options, this module:
 *  - serves pages newest first (order='desc') by reading pages from the end,
 *  - builds a summary (totals per cost type and per normalized category) across all pages,
 *  - tags each cost line with cost_category and each batch with po_date when the API gives no date.
 */
import { landedCostCategory, LANDED_COST_CATEGORIES, type LandedCostCategory } from '../lib/landed-cost-categories';

export type LandedCostDetail = {
  type?: string | null;
  amount?: number | string | null;
  quantity?: number | string | null;
  currency?: string | null;
  document?: { id?: number; type?: string; ref_number?: string | null; date?: string | null } | null;
  [key: string]: unknown;
};

export type LandedCostBatch = {
  batch?: { id?: number; type?: string; date?: string | null; [key: string]: unknown } | null;
  amount?: number | string | null;
  quantity?: number | string | null;
  currency?: string | null;
  details?: LandedCostDetail[] | null;
  [key: string]: unknown;
};

export type LandedCostPage = {
  current_page?: number;
  per_page?: number;
  last_page?: number;
  data?: LandedCostBatch[] | null;
  [key: string]: unknown;
};

const num = (v: unknown): number => {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
};

const round = (v: number, digits = 4): number => {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
};

/** Adds cost_category to every cost line and po_date (and date_source) to each batch. */
export function enrichLandedCostBatch(batch: LandedCostBatch): LandedCostBatch {
  const details = (batch.details ?? []).map((d) => ({ ...d, cost_category: landedCostCategory(d.type) }));
  const poDate = details.find((d) => d.cost_category === 'purchase_price' || d.cost_category === 'assembled_cost')?.document?.date ?? null;
  const header = batch.batch ? { ...batch.batch } : null;
  if (header) {
    header.po_date = poDate;
    if (!header.date) header.date_source = poDate ? 'po_date (batch.date is null in the API)' : 'unknown';
  }
  return { ...batch, batch: header, details };
}

/** Page number to request from the API so that page `page` comes back newest first. */
export function apiPageForDescending(page: number, lastPage: number): number {
  return Math.max(1, lastPage - page + 1);
}

export function toDescendingPage(apiPage: LandedCostPage, requestedPage: number): LandedCostPage {
  return {
    ...apiPage,
    current_page: requestedPage,
    order: 'desc',
    data: [...(apiPage.data ?? [])].reverse().map(enrichLandedCostBatch),
  };
}

export function toAscendingPage(apiPage: LandedCostPage): LandedCostPage {
  return { ...apiPage, order: 'asc', data: (apiPage.data ?? []).map(enrichLandedCostBatch) };
}

/**
 * Totals per raw cost type and per category across the given batches (oldest first, as the API
 * returns them). Per-unit values divide by the units of all batches, so they add up to total_per_unit.
 */
export function summarizeLandedCost(batches: LandedCostBatch[]) {
  const units = batches.reduce((s, b) => s + num(b.quantity), 0);
  const byType = new Map<string, { type: string; cost_category: LandedCostCategory; amount: number }>();
  for (const b of batches) {
    for (const d of b.details ?? []) {
      const type = String(d.type ?? 'Unknown');
      const row = byType.get(type) ?? { type, cost_category: landedCostCategory(type), amount: 0 };
      row.amount += num(d.amount);
      byType.set(type, row);
    }
  }
  const totalAmount = [...byType.values()].reduce((s, r) => s + r.amount, 0);
  const byCategory = LANDED_COST_CATEGORIES.map((category) => {
    const amount = [...byType.values()].filter((r) => r.cost_category === category).reduce((s, r) => s + r.amount, 0);
    return { cost_category: category, amount: round(amount, 2), per_unit: units > 0 ? round(amount / units) : null };
  }).filter((r) => r.amount !== 0);

  const latest = batches.length ? enrichLandedCostBatch(batches[batches.length - 1]) : null;
  const latestUnits = latest ? num(latest.quantity) : 0;
  const latestByCategory = latest
    ? LANDED_COST_CATEGORIES.map((category) => {
        const amount = (latest.details ?? [])
          .filter((d) => (d as { cost_category?: string }).cost_category === category)
          .reduce((s, d) => s + num(d.amount), 0);
        return { cost_category: category, amount: round(amount, 2), per_unit: latestUnits > 0 ? round(amount / latestUnits) : null };
      }).filter((r) => r.amount !== 0)
    : [];

  return {
    batches_count: batches.length,
    units,
    total_amount: round(totalAmount, 2),
    total_per_unit: units > 0 ? round(totalAmount / units) : null,
    by_category: byCategory,
    by_type: [...byType.values()]
      .map((r) => ({ ...r, amount: round(r.amount, 2), per_unit: units > 0 ? round(r.amount / units) : null }))
      .sort((a, b) => b.amount - a.amount),
    latest_batch: latest
      ? {
          batch: latest.batch,
          units: latestUnits,
          total_amount: round(num(latest.amount), 2),
          total_per_unit: latestUnits > 0 ? round(num(latest.amount) / latestUnits) : null,
          by_category: latestByCategory,
        }
      : null,
  };
}
