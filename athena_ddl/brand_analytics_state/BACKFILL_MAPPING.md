# Brand Analytics MCP state: ClickHouse -> Iceberg backfill mapping

The Brand Analytics MCP tools no longer touch ClickHouse. Their state lives in Iceberg tables in the
Glue database `brand_analytics_iceberg` (config `ATHENA_BRAND_ANALYTICS_STATE_DATABASE`), under
`s3://etl-glue-amazon-ads-prod-preprocessbucketreports6-1w0usrm0kq0j7/aws_etl/brand_analytics_iceberg/brand_analytics_iceberg/<table>/`.

## Order of work

1. Run `00_database.sql`, then `1x_*.table.sql`, then `2x_*_current.view.sql` in Athena, one statement
   per execution. They are generated from `BA_STATE_TABLES` in
   `src/tools/athena_tools/tools/brand_analytics/_state.ts` by `npx tsx scripts/render-ba-state-ddl.ts`;
   a test fails if the two drift.
2. Copy the ClickHouse rows (below) before deploying the MCP build that reads Iceberg; a tool reading
   an empty or missing table returns no state (and the RYG signals fall back to their ELSE branches
   until the system defaults are copied).
3. Spot-check: for each table, `count(*)` of `brand_analytics_iceberg.<t>_current` should equal
   `count()` of ClickHouse `etl.<t>_current`.

## Semantics (unchanged)

Same model as the ClickHouse `SharedReplacingMergeTree(version)` tables: append-only rows; the current
row of a business key is the one with the highest `version`; `is_active = false` on that row is a
tombstone (applied after picking the newest version). The MCP renders that dedupe inline
(`latestStateSql`), it does not depend on the views.

Copy either every ClickHouse row (full history, plain `SELECT * FROM analytics.<t>` without FINAL) or
only the collapsed rows (`SELECT * FROM analytics.<t> FINAL`). Both are correct; full history keeps the
audit trail. If you copy full history, keep `version` exactly: rows of one key that share a `version`
cannot be ordered on the Iceberg side (ClickHouse kept the last inserted), so prefer FINAL for any key
where that happens (`SELECT <key>, version, count() FROM analytics.<t> GROUP BY ALL HAVING count() > 1`).

## Type rules for every table

| ClickHouse | Iceberg (Athena DDL) | Conversion |
| --- | --- | --- |
| `UInt8 is_active` (0/1) | `boolean` | `is_active = 1` |
| `DateTime64(3, 'UTC')` | `timestamp` (UTC wall clock, microsecond precision) | value as is, e.g. `'2026-12-16 10:00:00.123'`; no time-zone shift |
| `Nullable(DateTime64(3, 'UTC'))` | `timestamp`, NULL kept | |
| `UInt16` / `UInt32` / `UInt64` / `Nullable(UInt64)` | `bigint` (NULL kept) | all values fit a signed bigint (ids are ~1.8e15) |
| `Nullable(UInt64) company_id` (RYG only) | `bigint`, NULL = system default | keep NULL, do not turn it into 0 |
| `Float64` / `Nullable(Float64)` | `double` | |
| `String` / `LowCardinality(String)` | `string` | keep empty strings as `''` (the tools use `''` as "unset", not NULL) |
| `Date` | `date` | |
| `Array(String)` | `array<string>` | |

Column names and order are identical to ClickHouse in every table; there is no rename.

## Per table

`version` is the ordering column in every table. "Key" is the business key the readers partition by.

### analytics.ba_ryg_thresholds -> brand_analytics_iceberg.ba_ryg_thresholds
Key: `coalesce(company_id, 0), tool, signal_group, metric, color`.

| column | ClickHouse | Iceberg |
| --- | --- | --- |
| company_id | Nullable(UInt64) | bigint (NULL = system default; the 0047 seed rows are all NULL) |
| user_id | String | string |
| tool | LowCardinality(String) | string |
| signal_group | LowCardinality(String) | string |
| metric | String | string |
| color | LowCardinality(String) | string |
| threshold_value | Float64 | double |
| signal_code | String | string |
| signal_description | String | string (the seed wrote `\x3B` escapes as `;` - copy the stored text) |
| is_active | UInt8 | boolean |
| version | DateTime64(3,'UTC') | timestamp |
| updated_at | DateTime64(3,'UTC') | timestamp |

The system defaults (company_id NULL, migration 0047_brand_analytics_ryg_seed) must be copied too:
every RYG signal in the SQP/SCP/growth-machine tools reads them.

### analytics.ba_competitor_asins -> brand_analytics_iceberg.ba_competitor_asins
Key: `company_id, marketplace_id, competitor_asin, against_my_asin, against_my_product_family`.

| column | ClickHouse | Iceberg |
| --- | --- | --- |
| company_id | UInt64 | bigint |
| marketplace_id | String | string |
| competitor_asin | String | string |
| competitor_brand | String | string |
| competitor_label | String | string |
| against_my_asin | String | string |
| against_my_product_family | String | string |
| priority | UInt16 (0 = unset) | bigint (0 = unset) |
| added_by | String | string |
| added_at | DateTime64(3,'UTC') | timestamp |
| is_active | UInt8 | boolean |
| version | DateTime64(3,'UTC') | timestamp |

### analytics.ba_tracked_search_terms -> brand_analytics_iceberg.ba_tracked_search_terms
Key: `company_id, marketplace_id, keyword, asin, parent_asin, product_family`.

| column | ClickHouse | Iceberg |
| --- | --- | --- |
| company_id | UInt64 | bigint |
| marketplace_id | String | string |
| asin | String | string |
| parent_asin | String | string |
| product_family | String | string |
| keyword | String | string |
| priority | UInt16 (0 = unset) | bigint |
| intent | String | string |
| added_by | String | string |
| added_at | DateTime64(3,'UTC') | timestamp |
| is_active | UInt8 | boolean |
| notes | String | string |
| version | DateTime64(3,'UTC') | timestamp |

### analytics.ba_analytics_watchlist -> brand_analytics_iceberg.ba_analytics_watchlist
Key: `company_id, marketplace_id, lower(watchlist_name)`.

| column | ClickHouse | Iceberg |
| --- | --- | --- |
| company_id | UInt64 | bigint |
| marketplace_id | String | string |
| watchlist_name | String | string |
| grain | String | string |
| entity_ids | Array(String) | array<string> |
| cadence | String | string |
| focus | String | string |
| owner | String | string |
| last_run_at | Nullable(DateTime64(3,'UTC')) | timestamp (NULL kept) |
| is_active | UInt8 | boolean |
| created_at | DateTime64(3,'UTC') | timestamp |
| updated_at | DateTime64(3,'UTC') | timestamp |
| created_by | String | string |
| updated_by | String | string |
| notes | String | string |
| version | DateTime64(3,'UTC') | timestamp |

### analytics.ba_sqp_query_details_uploads -> brand_analytics_iceberg.ba_sqp_query_details_uploads
Key: `company_id, marketplace_id, lower(keyword), period_start`.

| column | ClickHouse | Iceberg |
| --- | --- | --- |
| company_id | UInt64 | bigint |
| marketplace_id | String | string |
| keyword | String | string |
| period_start | Date | date |
| period_end | Date | date |
| total_impressions | Nullable(UInt64) | bigint |
| total_clicks | Nullable(UInt64) | bigint |
| total_click_rate | Nullable(Float64) | double |
| competitors_json | String (JSON array) | string (same JSON text) |
| uploaded_by | String | string |
| uploaded_at | DateTime64(3,'UTC') | timestamp |
| source_screenshot_s3_uri | String | string |
| raw_extracted_json | String | string |
| is_active | UInt8 | boolean |
| version | DateTime64(3,'UTC') | timestamp |

### analytics.ba_user_intents -> brand_analytics_iceberg.ba_user_intents
Key: `company_id, intent_id`.

| column | ClickHouse | Iceberg |
| --- | --- | --- |
| id | UInt64 | bigint |
| company_id | UInt64 | bigint |
| intent_id | String | string |
| intent_name | String | string |
| customer_need | String | string |
| status | LowCardinality(String) | string |
| search_term_count | UInt32 | bigint |
| source | String | string |
| clustering_run_id | Nullable(UInt64) | bigint (NULL kept) |
| created_at | DateTime64(3,'UTC') | timestamp |
| created_by | String | string |
| is_active | UInt8 | boolean |
| version | DateTime64(3,'UTC') | timestamp |

### analytics.ba_search_term_to_intent -> brand_analytics_iceberg.ba_search_term_to_intent
Key: `company_id, lower(search_term), intent_id`.

| column | ClickHouse | Iceberg |
| --- | --- | --- |
| id | UInt64 | bigint |
| company_id | UInt64 | bigint |
| search_term | String | string |
| intent_id | String | string |
| confidence | Float64 | double |
| contribution_pct | Float64 | double |
| source | String | string |
| created_at | DateTime64(3,'UTC') | timestamp |
| created_by | String | string |
| is_active | UInt8 | boolean |
| version | DateTime64(3,'UTC') | timestamp |

### analytics.ba_intent_cluster_audit -> brand_analytics_iceberg.ba_intent_cluster_audit
Key: `company_id, id`.

| column | ClickHouse | Iceberg |
| --- | --- | --- |
| id | UInt64 | bigint |
| company_id | UInt64 | bigint |
| operation_type | LowCardinality(String) | string |
| status | LowCardinality(String) | string |
| input_search_terms_count | UInt32 | bigint |
| output_intents_count | UInt32 | bigint |
| output_mapping | String (JSON or '') | string |
| llm_model | String | string |
| llm_input_tokens | Nullable(UInt64) | bigint (NULL kept) |
| llm_output_tokens | Nullable(UInt64) | bigint (NULL kept) |
| created_at | DateTime64(3,'UTC') | timestamp |
| created_by | String | string |
| is_active | UInt8 | boolean |
| version | DateTime64(3,'UTC') | timestamp |

## One way to copy

Export from ClickHouse as Parquet or JSONEachRow (e.g. `SELECT * FROM analytics.ba_competitor_asins
FORMAT Parquet`), land it as a temporary Athena table over S3, then:

```sql
INSERT INTO brand_analytics_iceberg.ba_competitor_asins
SELECT company_id, marketplace_id, competitor_asin, competitor_brand, competitor_label, against_my_asin,
       against_my_product_family, CAST(priority AS bigint), added_by,
       CAST(added_at AS timestamp(6)), is_active = 1, CAST(version AS timestamp(6))
FROM tmp_export.ba_competitor_asins;
```

(Adjust the casts to how the export typed each column; `is_active = 1` turns the UInt8 into a boolean.)

## Not migrated (read-only sources)

The read-only ClickHouse sources the tools used are replaced by lakehouse tables that already exist:
`etl.ba_marketplaces` -> `lh_marts.ba_marketplaces` (marketplace resolution and country codes),
`etl.asin_revenue_class_daily` -> `lh_marts.asin_revenue_class_daily`, and the SQP/SCP/search-terms/
inventory views -> their `lh_marts.*` counterparts (already in use by the report tools).
