-- Tool: supply_chain_inspect_inventory_sku_snapshot
-- Purpose: return the raw inventory_planning_snapshot row(s) for a specific SKU + marketplace.
-- Source: ClickHouse etl.inventory_planning_snapshot (a view over etl.inventory_planning_core,
-- rebuilt daily at 08:00 UTC). The Athena copy of the snapshot is no longer refreshed.
-- Notes:
-- - company_id filtering is REQUIRED for authorization.
-- - This query always filters to the latest (year,month,day) partition for the permitted company_ids.
-- - The main SELECT reads only the snapshot (no joins), so pil.* keeps unqualified column names.

WITH latest_snapshot AS (
  SELECT pil.year AS year, pil.month AS month, pil.day AS day
  FROM etl.inventory_planning_snapshot AS pil
  WHERE has({{company_ids_array}}, toUInt64(pil.company_id))
  GROUP BY pil.year, pil.month, pil.day
  ORDER BY toInt32(pil.year) DESC, toInt32(pil.month) DESC, toInt32(pil.day) DESC
  LIMIT 1
)

SELECT
  pil.*,

  -- Naming fix: this metric is the average *purchase* price, but upstream snapshot uses average_item_price.
  -- Emit a standardized alias so clients can rely on the corrected field name.
  pil.average_item_price AS average_purchase_price,

  -- Standardized aliases for MCP output parsing/beautification
  pil.inventory_id AS item_ref_inventory_id,
  pil.sku AS item_ref_sku,
  CAST(NULL AS Nullable(String)) AS item_ref_asin,
  pil.country_code AS item_ref_marketplace,
  pil.product_name AS item_ref_item_name,
  pil.asin_img_path AS item_ref_item_icon_url,

  pil.year AS snapshot_year,
  pil.month AS snapshot_month,
  pil.day AS snapshot_day

FROM etl.inventory_planning_snapshot AS pil

WHERE
  has({{company_ids_array}}, toUInt64(pil.company_id))

  AND (pil.year, pil.month, pil.day) IN (SELECT year, month, day FROM latest_snapshot)

  AND (
    NOT {{apply_sku_filter_sql}}
    OR upper(trimBoth(replaceRegexpAll(coalesce(pil.sku, ''), '[‐‑‒–—−]', '-')))
       = upper(trimBoth(replaceRegexpAll({{sku_sql}}, '[‐‑‒–—−]', '-')))
  )
  AND (
    NOT {{apply_marketplace_filter_sql}}
    OR upper(trimBoth(coalesce(pil.country_code, ''))) = upper(trimBoth({{marketplace_sql}}))
  )

LIMIT {{limit_top_n}}
