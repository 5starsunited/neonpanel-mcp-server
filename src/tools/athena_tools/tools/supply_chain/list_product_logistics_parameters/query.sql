-- Tool: supply_chain_list_product_logistics_parameters
-- Purpose: return product logistics parameters (vendor, product_spec, dimensions, box params, MOQ)
--          from the latest inventory_planning_snapshot partition.
-- Source: ClickHouse etl.inventory_planning_snapshot (a view over etl.inventory_planning_core,
-- rebuilt daily at 08:00 UTC). The Athena copy of the snapshot is no longer refreshed.
-- Notes:
-- - company_id filtering is REQUIRED for authorization.
-- - Keep the result set intentionally narrow (avoid returning pil.*).

WITH latest_snapshot AS (
  SELECT pil.year AS year, pil.month AS month, pil.day AS day
  FROM etl.inventory_planning_snapshot AS pil
  WHERE has({{company_ids_array}}, toUInt64(pil.company_id))
  GROUP BY pil.year, pil.month, pil.day
  ORDER BY toInt32(pil.year) DESC, toInt32(pil.month) DESC, toInt32(pil.day) DESC
  LIMIT 1
)

SELECT
  -- Core logistics fields
  pil.company_id AS company_id,
  pil.brand AS brand,
  pil.vendor AS vendor,
  pil.product_family AS product_family,
  pil.vendor_product_specs AS vendor_product_specs,
  pil.optional_product_code AS optional_product_code,
  pil.optional_product_code_type AS optional_product_code_type,

  pil.product_weight AS product_weight,
  pil.product_length AS product_length,
  pil.product_depth AS product_depth,
  pil.product_height AS product_height,
  pil.length_and_girth AS length_and_girth,

  pil.box_quantity AS box_quantity,
  pil.box_height AS box_height,
  pil.box_depth AS box_depth,
  pil.box_length AS box_length,
  pil.box_weight AS box_weight,
  pil.moq AS moq,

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
    ({{apply_inventory_ids_filter_sql}} AND has({{inventory_ids_array}}, toInt64(coalesce(pil.inventory_id, 0))))
    OR (
      {{apply_sku_filter_sql}}
      AND upper(trimBoth(replaceRegexpAll(coalesce(pil.sku, ''), '[‐‑‒–—−]', '-')))
          = upper(trimBoth(replaceRegexpAll({{sku_sql}}, '[‐‑‒–—−]', '-')))
    )
  )

LIMIT {{limit_top_n}}
