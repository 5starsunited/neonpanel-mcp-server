/**
 * Amazon fulfillment center (FC) → US region (West / Central / East).
 *
 * FC_REGIONS_SQL is the Athena port of the ClickHouse view etl.amazon_fulfillment_center_regions
 * (clickhouse_etl migration 0108): state first, 5-digit ZIP as fallback, over the NeonPanel FC
 * dictionary (Aurora amazon_fulfillment_centers, here its lakehouse copy lh_aurora). The FBA
 * ledger tool joins it in SQL; shipment_arrival_oracle loads it once (cached) and hands it to its
 * queries as an inline CTE. Keep the rule in step with the QuickSight "FC Region" field.
 */
import { logger } from '../../../../logging/logger';
import { runLakehouseQuery } from './lakehouse';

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

const WEST_STATES = "'WA','OR','CA','NV','AZ','UT','ID','MT','WY','CO','NM','AK','HI'";
const CENTRAL_STATES = "'ND','SD','NE','KS','OK','TX','MN','IA','MO','AR','LA','WI','IL'";
const EAST_STATES =
  "'AL','CT','DC','DE','FL','GA','IN','KY','MA','MD','ME','MI','MS','NC','NH'," +
  "'NJ','NY','OH','PA','RI','SC','TN','VA','VT','WV','PR'";

/**
 * Athena SELECT returning one row per FC name: fc_name, fc_state, fc_postal_code, fc_country_code,
 * fc_country, fc_amazon_marketplace_id, fc_region. A name can repeat across marketplaces: the US
 * row wins, then the newest (highest id).
 */
export const FC_REGIONS_SQL = `SELECT
    fc_name,
    CASE WHEN state_code IN (${WEST_STATES}, ${CENTRAL_STATES}, ${EAST_STATES})
              AND coalesce(marketplace_code, 'US') = 'US' THEN state_code END AS fc_state,
    substr(postal_code, 1, 5) AS fc_postal_code,
    marketplace_code AS fc_country_code,
    marketplace_country AS fc_country,
    amazon_marketplace_id AS fc_amazon_marketplace_id,
    CASE
        WHEN marketplace_code IS NOT NULL AND marketplace_code <> 'US' THEN 'Non-US'
        WHEN state_code IN (${WEST_STATES}) THEN 'West'
        WHEN state_code IN (${CENTRAL_STATES}) THEN 'Central'
        WHEN state_code IN (${EAST_STATES}) THEN 'East'
        WHEN NOT regexp_like(postal_code, '^[0-9]{5}') THEN 'Unknown'
        WHEN postal_code LIKE '885%' THEN 'Central'
        WHEN postal_code LIKE '59%' THEN 'West'
        WHEN substr(postal_code, 1, 1) IN ('8', '9') THEN 'West'
        WHEN substr(postal_code, 1, 1) IN ('5', '6', '7') THEN 'Central'
        ELSE 'East'
    END AS fc_region
FROM (
    SELECT
        upper(trim(fc.name)) AS fc_name,
        upper(trim(coalesce(fc.state_or_province, ''))) AS state_code,
        trim(coalesce(fc.postal_code, '')) AS postal_code,
        nullif(m.code, '') AS marketplace_code,
        nullif(m.country, '') AS marketplace_country,
        nullif(m.amazon_marketplace_id, '') AS amazon_marketplace_id,
        row_number() OVER (
            PARTITION BY upper(trim(fc.name))
            ORDER BY CASE WHEN coalesce(m.code, '') = 'US' THEN 1 ELSE 0 END DESC, fc.id DESC
        ) AS rn
    FROM lh_aurora.amazon_fulfillment_centers AS fc
    LEFT JOIN lh_aurora.amazon_marketplaces AS m ON m.id = fc.marketplace_id
    WHERE trim(fc.name) <> ''
)
WHERE rn = 1`;

const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
let cache: { loadedAt: number; map: Map<string, FcRegionEntry> } | undefined;

export async function loadFcRegionMap(): Promise<Map<string, FcRegionEntry>> {
  if (cache && Date.now() - cache.loadedAt < CACHE_TTL_MS) return cache.map;
  const result = await runLakehouseQuery(FC_REGIONS_SQL, 10_000);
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
