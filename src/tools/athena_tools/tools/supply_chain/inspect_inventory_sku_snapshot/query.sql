-- Tool: supply_chain_inspect_inventory_sku_snapshot
-- Purpose: return the raw inventory_planning_snapshot row(s) for a specific SKU + marketplace.
-- Source: lakehouse lh_marts.inventory_planning_core (Athena), rebuilt hourly by the lakehouse MERGE
-- service; it replaces ClickHouse etl.inventory_planning_snapshot (a view over etl.inventory_planning_core).
-- Notes:
-- - company_id filtering is REQUIRED for authorization.
-- - This query always filters to the latest (year,month,day) partition for the permitted company_ids.
-- - The main SELECT reads only the snapshot (no joins), so pil.* keeps unqualified column names.

WITH latest_snapshot AS (
  SELECT pil.year AS year, pil.month AS month, pil.day AS day
  FROM lh_marts.inventory_planning_core AS pil
  WHERE contains({{company_ids_array}}, CAST(pil.company_id AS bigint))
  GROUP BY pil.year, pil.month, pil.day
  ORDER BY CAST(pil.year AS integer) DESC, CAST(pil.month AS integer) DESC, CAST(pil.day AS integer) DESC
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
  CAST(NULL AS varchar) AS item_ref_asin,
  pil.country_code AS item_ref_marketplace,
  pil.product_name AS item_ref_item_name,
  pil.asin_img_path AS item_ref_item_icon_url,

  pil.year AS snapshot_year,
  pil.month AS snapshot_month,
  pil.day AS snapshot_day

FROM lh_marts.inventory_planning_core AS pil

WHERE
  contains({{company_ids_array}}, CAST(pil.company_id AS bigint))

  AND EXISTS (SELECT 1 FROM latest_snapshot ls WHERE ls.year = pil.year AND ls.month = pil.month AND ls.day = pil.day)

  AND (
    NOT {{apply_sku_filter_sql}}
    OR upper(trim(regexp_replace(coalesce(pil.sku, ''), '[‐‑‒–—−]', '-')))
       = upper(trim(regexp_replace({{sku_sql}}, '[‐‑‒–—−]', '-')))
  )
  AND (
    NOT {{apply_marketplace_filter_sql}}
    OR upper(trim(coalesce(pil.country_code, ''))) = upper(trim({{marketplace_sql}}))
  )

LIMIT {{limit_top_n}}
