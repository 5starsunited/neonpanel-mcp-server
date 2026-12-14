// One-off migration of manual forecasts from ClickHouse analytics.sales_forecast (UI uploads mapped
// by clickhouse_etl 0065 and the old direct MCP writes) into forecasts_v2 through PUT /forecasts.

/** Old scenario slug -> scenarios.id. Slugs not listed here (test scenarios) are not migrated. */
export const LEGACY_SCENARIO_MAP: Readonly<Record<string, number>> = {
  plan_actual: 10, // Flat Scenario
  'sales-plan-08-07-2026': 10, // Flat Scenario
  'growth-10-20': 8, // Growth 20
  'growth-10-q4-promo': 7, // Growth 10
  strategic_plan_2026: 3, // Strategic Growth
};

export const BATCH_SIZE = 500;
export const MIGRATION_AUTHOR = 'legacy-forecast-migration';

export type LegacyRow = {
  inventory_id: number;
  sku: string;
  country_code: string;
  sales_channel: string;
  scenario_uuid: string;
  forecast_period: string;
  units_sold: number;
  sales_amount: number | null;
  currency: string;
  origin: string;
  author_name: string;
  updated_at: string;
};

/** Average unit price by `${sku}|${marketplace}`; EU prices come from EUR orders of any EU marketplace. */
export type PriceRow = { sku: string; marketplace: string; price_365d: number | null; price_all: number | null };

export type MigrationBatch = {
  marketplace: string;
  scenario_uuid: string;
  origin: string;
  reason: string;
  items: Array<Record<string, unknown>>;
};

export type MigrationPlan = {
  batches: MigrationBatch[];
  stats: {
    source_rows: number;
    migrated_rows: number;
    skipped_by_scenario: Record<string, number>;
    duplicates_dropped: number;
    sales_amount: { from_source: number; estimated_365d: number; estimated_all_time: number; zero_no_price: number };
  };
};

function priceKey(sku: string, marketplace: string): string {
  return `${sku.trim().toLowerCase()}|${marketplace.toUpperCase()}`;
}

export function buildMigrationPlan(rows: LegacyRow[], prices: PriceRow[]): MigrationPlan {
  const priceBy = new Map(prices.map((price) => [priceKey(price.sku, price.marketplace), price]));
  const stats: MigrationPlan['stats'] = {
    source_rows: rows.length,
    migrated_rows: 0,
    skipped_by_scenario: {},
    duplicates_dropped: 0,
    sales_amount: { from_source: 0, estimated_365d: 0, estimated_all_time: 0, zero_no_price: 0 },
  };

  // Several old scenarios can map to one scenario id: keep the newest row of a forecasts_v2 key.
  const newest = new Map<string, { row: LegacyRow; scenarioId: number }>();
  for (const row of rows) {
    const scenarioId = LEGACY_SCENARIO_MAP[row.scenario_uuid];
    if (scenarioId === undefined) {
      stats.skipped_by_scenario[row.scenario_uuid] = (stats.skipped_by_scenario[row.scenario_uuid] ?? 0) + 1;
      continue;
    }
    const item = row.inventory_id > 0 ? `i${row.inventory_id}` : `s${row.sku.trim().toLowerCase()}`;
    const key = [scenarioId, row.country_code.toUpperCase(), (row.sales_channel || 'Amazon').toLowerCase(), item, row.forecast_period].join('|');
    const existing = newest.get(key);
    if (existing) {
      stats.duplicates_dropped += 1;
      if (existing.row.updated_at >= row.updated_at) continue;
    }
    newest.set(key, { row, scenarioId });
  }

  const groups = new Map<string, MigrationBatch>();
  const sorted = [...newest.values()].sort((a, b) =>
    [a.row.country_code, a.row.origin, a.row.scenario_uuid, a.row.author_name, a.row.sku, a.row.forecast_period].join('\u0000')
      .localeCompare([b.row.country_code, b.row.origin, b.row.scenario_uuid, b.row.author_name, b.row.sku, b.row.forecast_period].join('\u0000')));
  for (const { row, scenarioId } of sorted) {
    const marketplace = row.country_code.toUpperCase();
    let salesAmount = row.sales_amount;
    if (salesAmount === null) {
      const price = priceBy.get(priceKey(row.sku, marketplace));
      const unitPrice = price?.price_365d ?? price?.price_all ?? null;
      if (price?.price_365d != null) stats.sales_amount.estimated_365d += 1;
      else if (price?.price_all != null) stats.sales_amount.estimated_all_time += 1;
      else stats.sales_amount.zero_no_price += 1;
      salesAmount = unitPrice === null ? 0 : Math.round(row.units_sold * unitPrice * 100) / 100;
    } else {
      stats.sales_amount.from_source += 1;
    }

    // One reason per batch, so a batch never mixes marketplaces, origins, old scenarios or authors.
    const groupKey = [marketplace, row.origin, row.scenario_uuid, row.author_name].join('\u0000');
    let group = groups.get(groupKey);
    if (!group) {
      const author = row.author_name ? `, author ${row.author_name}` : '';
      group = {
        marketplace,
        scenario_uuid: row.scenario_uuid,
        origin: row.origin,
        reason: `Migrated from ClickHouse analytics.sales_forecast (origin ${row.origin || 'unknown'}, scenario ${row.scenario_uuid}${author})`,
        items: [],
      };
      groups.set(groupKey, group);
    }
    group.items.push({
      scenario_id: scenarioId,
      marketplace,
      sales_channel: row.sales_channel || 'Amazon',
      ...(row.inventory_id > 0 ? { inventory_id: row.inventory_id } : { sku: row.sku.trim() }),
      period: row.forecast_period,
      units_sold: row.units_sold,
      sales_amount: salesAmount,
      ...(row.currency ? { currency: row.currency.toUpperCase() } : {}),
    });
    stats.migrated_rows += 1;
  }

  const batches: MigrationBatch[] = [];
  for (const group of groups.values()) {
    for (let start = 0; start < group.items.length; start += BATCH_SIZE) {
      batches.push({ ...group, items: group.items.slice(start, start + BATCH_SIZE) });
    }
  }
  return { batches, stats };
}
