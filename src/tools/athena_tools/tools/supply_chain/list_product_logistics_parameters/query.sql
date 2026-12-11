-- Tool: supply_chain_list_product_logistics_parameters
-- Purpose: return product logistics parameters (vendor, product_spec, dimensions, box params, MOQ)
--          from the latest inventory_planning_snapshot partition.
-- Source: lakehouse lh_marts.inventory_planning_core (Athena), rebuilt hourly by the lakehouse MERGE
-- service; it replaces ClickHouse etl.inventory_planning_snapshot (a view over etl.inventory_planning_core).
-- Notes:
-- - company_id filtering is REQUIRED for authorization.
-- - Keep the result set intentionally narrow (avoid returning pil.*).

WITH latest_snapshot AS (
  SELECT pil.year AS year, pil.month AS month, pil.day AS day
  FROM lh_marts.inventory_planning_core AS pil
  WHERE contains({{company_ids_array}}, CAST(pil.company_id AS bigint))
  GROUP BY pil.year, pil.month, pil.day
  ORDER BY CAST(pil.year AS integer) DESC, CAST(pil.month AS integer) DESC, CAST(pil.day AS integer) DESC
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
    ({{apply_inventory_ids_filter_sql}} AND contains({{inventory_ids_array}}, CAST(coalesce(pil.inventory_id, 0) AS bigint)))
    OR (
      {{apply_sku_filter_sql}}
      AND upper(trim(regexp_replace(coalesce(pil.sku, ''), '[‐‑‒–—−]', '-')))
          = upper(trim(regexp_replace({{sku_sql}}, '[‐‑‒–—−]', '-')))
    )
  )

LIMIT {{limit_top_n}}
