-- Tool: forecasting_compare_sales_forecast_scenarios (selected items)
-- Source: lh_marts.inventory_planning_core (latest snapshot) with lh_marts.sku_dimensions for the
--   product attributes. Inlined as the items CTE of query.sql / query_grouped.sql, and run on its own
--   so register.ts can attach the item attributes to the NeonPanel forecasts (NeonPanel Forecasts API).
-- One row per company x SKU x marketplace (lowest inventory_id), at most {{max_items}} (0 = all).
-- Notes:
-- - company_id filtering is REQUIRED for authorization.
SELECT
  ranked_items.company_id, ranked_items.inventory_id, ranked_items.sku, ranked_items.marketplace_key,
  ranked_items.child_asin, ranked_items.parent_asin, ranked_items.asin, ranked_items.product_name,
  ranked_items.product_family, ranked_items.brand, ranked_items.snapshot_date
FROM (
  SELECT filtered_items.*, row_number() OVER (
    ORDER BY filtered_items.company_id ASC, filtered_items.inventory_id ASC
  ) AS item_rank
  FROM (
    SELECT
      CAST(pil.company_id AS bigint) AS company_id, CAST(pil.inventory_id AS bigint) AS inventory_id,
      coalesce(pil.sku, pil.merchant_sku, pil.ii_sku_key) AS sku,
      pil.country_code AS marketplace_key,
      coalesce(nullif(dim.child_asin, ''), pil.child_asin) AS child_asin,
      coalesce(nullif(dim.parent_asin, ''), pil.parent_asin) AS parent_asin,
      pil.asin,
      coalesce(nullif(dim.title, ''), pil.product_name) AS product_name,
      coalesce(nullif(dim.product_family, ''), pil.product_family) AS product_family,
      coalesce(nullif(dim.brand, ''), pil.brand) AS brand,
      concat(pil.year, '-', lpad(pil.month, 2, '0'), '-', lpad(pil.day, 2, '0')) AS snapshot_date,
      row_number() OVER (
        PARTITION BY pil.company_id, coalesce(pil.sku, pil.merchant_sku, pil.ii_sku_key), pil.country_code
        ORDER BY pil.inventory_id ASC
      ) AS dedup_rank
    FROM lh_marts.inventory_planning_core AS pil
    INNER JOIN (
      SELECT snap.year, snap.month, snap.day
      FROM lh_marts.inventory_planning_core AS snap
      WHERE contains({{company_ids_array}}, CAST(snap.company_id AS bigint))
      GROUP BY snap.year, snap.month, snap.day
      ORDER BY CAST(snap.year AS integer) DESC, CAST(snap.month AS integer) DESC, CAST(snap.day AS integer) DESC
      LIMIT 1
    ) AS s ON pil.year = s.year AND pil.month = s.month AND pil.day = s.day
    LEFT JOIN (
      SELECT ranked_dim.*
      FROM (
        SELECT d.company_id, d.inventory_id, d.child_asin, d.parent_asin, d.title, d.product_family, d.brand,
          row_number() OVER (PARTITION BY d.company_id, d.inventory_id ORDER BY d.source_updated_at DESC) AS dim_rank
        FROM lh_marts.sku_dimensions AS d
        WHERE contains({{company_ids_array}}, CAST(d.company_id AS bigint))
      ) AS ranked_dim
      WHERE ranked_dim.dim_rank = 1
    ) AS dim
      ON CAST(dim.company_id AS bigint) = CAST(pil.company_id AS bigint)
      AND CAST(dim.inventory_id AS bigint) = CAST(pil.inventory_id AS bigint)
    WHERE contains({{company_ids_array}}, CAST(pil.company_id AS bigint))
      AND (
        {{apply_all_items_filter_sql}}
        OR ({{apply_inventory_id_filter_sql}} AND contains({{inventory_ids_array}}, CAST(pil.inventory_id AS bigint)))
        OR ({{apply_sku_filter_sql}}
          AND (contains({{sku_array}}, coalesce(pil.sku, pil.merchant_sku, pil.ii_sku_key))
            OR contains({{sku_lower_array}}, lower(coalesce(pil.sku, pil.merchant_sku, pil.ii_sku_key)))
            OR contains({{sku_normalized_array}}, lower(trim(coalesce(pil.sku, pil.merchant_sku, pil.ii_sku_key)))))
          AND ({{marketplace_lower_sql}} IS NULL OR lower(trim(pil.country_code)) = {{marketplace_lower_sql}}))
        OR ({{apply_parent_asin_filter_sql}}
          AND (contains({{parent_asins_array}}, pil.parent_asin) OR contains({{parent_asins_lower_array}}, lower(pil.parent_asin))))
        OR ({{apply_product_family_filter_sql}}
          AND (contains({{product_families_array}}, pil.product_family)
            OR contains({{product_families_lower_array}}, lower(pil.product_family))))
      )
  ) AS filtered_items
  WHERE filtered_items.dedup_rank = 1
) AS ranked_items
WHERE {{max_items}} = 0 OR ranked_items.item_rank <= {{max_items}}
