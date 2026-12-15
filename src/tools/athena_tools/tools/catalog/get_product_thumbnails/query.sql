-- Tool: catalog_get_product_thumbnails
-- Source: Lakehouse lh_marts.inventory_planning_core (Athena), latest snapshot of ONE company;
-- it replaces ClickHouse etl.inventory_planning_snapshot.
-- Authorization: company_id is checked against the caller's permitted companies before
-- this runs, and every row is filtered by it, so an ASIN never resolves across companies.

WITH latest_snapshot AS (
  SELECT pil.year AS year, pil.month AS month, pil.day AS day
  FROM lh_marts.inventory_planning_core AS pil
  WHERE pil.company_id = {{company_id}}
  GROUP BY pil.year, pil.month, pil.day
  ORDER BY CAST(pil.year AS integer) DESC, CAST(pil.month AS integer) DESC, CAST(pil.day AS integer) DESC
  LIMIT 1
)
SELECT
  s.child_asin AS child_asin,
  upper(s.country_code) AS country_code,
  s.inventory_id AS inventory_id,
  s.asin_img_path AS asin_img_path
FROM lh_marts.inventory_planning_core AS s
CROSS JOIN latest_snapshot AS snapshot
WHERE s.company_id = {{company_id}}
  AND s.year = snapshot.year AND s.month = snapshot.month AND s.day = snapshot.day
  AND (
    contains({{asins_array}}, upper(coalesce(s.child_asin, '')))
    OR contains({{inventory_ids_array}}, coalesce(CAST(s.inventory_id AS bigint), CAST(0 AS bigint)))
  )
LIMIT 5000
