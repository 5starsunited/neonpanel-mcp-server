/**
 * Amazon fulfillment center (FC) → US region (West / Central / East).
 *
 * The classification lives in ClickHouse as etl.amazon_fulfillment_center_regions
 * (clickhouse_etl migration 0108): state first, 5-digit ZIP as fallback, over the NeonPanel
 * FC dictionary. The same view feeds etl.fba_ledger_fc_daily_serving and the QuickSight
 * ledger dataset, so the rule exists in one place.
 *
 * Athena-backed tools (shipment_arrival_oracle) cannot join ClickHouse, so the map is loaded
 * here and handed to their queries as an inline CTE.
 */
import { runClickHouseQuery } from '../../../../clients/clickhouse';
import { logger } from '../../../../logging/logger';

export const FC_REGIONS = ['West', 'Central', 'East', 'Non-US', 'Unknown'] as const;
export type FcRegion = (typeof FC_REGIONS)[number];

export type FcRegionEntry = { name: string; state: string | null; country: string | null; region: FcRegion };

type FcRegionRow = {
  fc_name?: string | null;
  fc_state?: string | null;
  fc_country_code?: string | null;
  fc_region?: string | null;
};

function isRegion(value: unknown): value is FcRegion {
  return typeof value === 'string' && (FC_REGIONS as readonly string[]).includes(value);
}

export function buildFcRegionMap(rows: FcRegionRow[]): Map<string, FcRegionEntry> {
  const map = new Map<string, FcRegionEntry>();
  for (const row of rows) {
    const name = row.fc_name?.trim().toUpperCase();
    if (!name) continue;
    map.set(name, {
      name,
      state: row.fc_state || null,
      country: row.fc_country_code || null,
      region: isRegion(row.fc_region) ? row.fc_region : 'Unknown',
    });
  }
  return map;
}

const FC_REGION_SQL = `
SELECT fc_name, fc_state, fc_country_code, fc_region
FROM etl.amazon_fulfillment_center_regions
`;

const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
let cache: { loadedAt: number; map: Map<string, FcRegionEntry> } | undefined;

export async function loadFcRegionMap(): Promise<Map<string, FcRegionEntry>> {
  if (cache && Date.now() - cache.loadedAt < CACHE_TTL_MS) return cache.map;
  const result = await runClickHouseQuery({ query: FC_REGION_SQL, timeoutMs: 20_000 });
  const map = buildFcRegionMap(result.rows as FcRegionRow[]);
  cache = { loadedAt: Date.now(), map };
  logger.info({ fc_count: map.size }, 'Loaded Amazon FC region map');
  return map;
}

/** For tests. */
export function resetFcRegionMapCache(): void {
  cache = undefined;
}

function sqlLiteral(value: string | null): string {
  return value === null ? 'CAST(NULL AS VARCHAR)' : `'${value.replace(/'/g, "''")}'`;
}

/**
 * Athena/Trino CTE `fc_region_map(fc_name, fc_state, fc_country, fc_region)`.
 * Rendered without the leading WITH so callers can chain other CTEs.
 */
export function fcRegionCteSql(map: Map<string, FcRegionEntry>): string {
  if (map.size === 0) {
    return `fc_region_map AS (
  SELECT CAST(NULL AS VARCHAR) AS fc_name, CAST(NULL AS VARCHAR) AS fc_state,
         CAST(NULL AS VARCHAR) AS fc_country, CAST(NULL AS VARCHAR) AS fc_region
  WHERE FALSE
)`;
  }
  const values = [...map.values()]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((e) => `(${sqlLiteral(e.name)}, ${sqlLiteral(e.state)}, ${sqlLiteral(e.country)}, ${sqlLiteral(e.region)})`)
    .join(',\n    ');
  return `fc_region_map AS (
  SELECT * FROM (VALUES
    ${values}
  ) AS t(fc_name, fc_state, fc_country, fc_region)
)`;
}
