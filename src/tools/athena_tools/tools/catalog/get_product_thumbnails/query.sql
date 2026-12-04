-- Tool: catalog_get_product_thumbnails
-- Source: ClickHouse etl.inventory_planning_snapshot, latest snapshot of ONE company.
-- Authorization: company_id is checked against the caller's permitted companies before
-- this runs, and every row is filtered by it, so an ASIN never resolves across companies.

WITH latest_snapshot AS (
  SELECT pil.year AS year, pil.month AS month, pil.day AS day
  FROM etl.inventory_planning_snapshot AS pil
  WHERE pil.company_id = {{company_id}}
  GROUP BY pil.year, pil.month, pil.day
  ORDER BY toInt32(pil.year) DESC, toInt32(pil.month) DESC, toInt32(pil.day) DESC
  LIMIT 1
)
SELECT
  s.child_asin AS child_asin,
  upper(s.country_code) AS country_code,
  s.inventory_id AS inventory_id,
  s.asin_img_path AS asin_img_path
FROM etl.inventory_planning_snapshot AS s
CROSS JOIN latest_snapshot AS snapshot
WHERE s.company_id = {{company_id}}
  AND s.year = snapshot.year AND s.month = snapshot.month AND s.day = snapshot.day
  AND (
    has({{asins_array}}, upper(coalesce(s.child_asin, '')))
    OR has({{inventory_ids_array}}, coalesce(s.inventory_id, toInt64(0)))
  )
LIMIT 5000
