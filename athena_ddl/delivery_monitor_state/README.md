# Delivery Monitor state on Iceberg

Replaces ClickHouse `analytics.dm_*` (clickhouse_etl migrations 0109-0112). Glue database
`delivery_monitor_iceberg`, location
`s3://etl-glue-amazon-ads-prod-preprocessbucketreports6-1w0usrm0kq0j7/aws_etl/delivery_monitor_iceberg/delivery_monitor_iceberg/`.
Created in prod on 2026-12-16 and backfilled from ClickHouse (latest version of every row; counts and
content verified).

Writers: the `etl/delivery_monitor` worker in clickhouse_etl and the `delivery_monitor_*` MCP tools,
both through Athena (workgroup `lakehouse`). Readers: the same two, and the QuickSight dataset
`lh-01-rls-delivery-monitor`.

Same contract as ClickHouse ReplacingMergeTree(version): every write INSERTs a new row with a newer
version column, and the current row of a business key is the one with the highest version. The
`<table>_current` views return exactly that, with `is_active = 1` where ClickHouse's `etl.*_current`
filtered on it. `dm_asin_daily_rollup` ports `etl.dm_asin_daily_rollup`.

`schema.json` lists, per table, the business key, the version column, the current-view filter and every
column with its Athena type and its old ClickHouse type. Types: integers are `bigint` (0/1 flags stay
`bigint`), floats `double`, `DateTime64` is `timestamp` (UTC, no zone), `Date` is `date`, arrays are
`array<string>` / `array<bigint>`. Nullable stays nullable; everything else is written non-null, with the
same defaults as before ('' and 0).

Iceberg commits are optimistic: two writers committing to one table at the same moment can fail with
ICEBERG_COMMIT_ERROR; writers retry. Many small INSERTs leave small files: run
`OPTIMIZE <table> REWRITE DATA USING BIN_PACK` now and then.

| Table | Business key | Version | Writers |
|---|---|---|---|
| dm_tracked_asins | company_id, marketplace_id, asin | version | MCP |
| dm_regions | company_id, region_code | version | MCP, worker (caches location_code) |
| dm_thresholds | company_id, threshold_key | version | MCP |
| dm_company_settings | company_id | version | MCP |
| dm_snapshots_raw | capture_date, location_code, asin, task_id | version | worker, MCP ad-hoc checks |
| dm_offers | capture_date, location_code, asin, task_id, offer_rank | inserted_at | worker, MCP ad-hoc checks |
| dm_daily_signals | company_id, asin, region_code, capture_date | version | worker |
| dm_runs | capture_date, region_code, location_code, run_id | version | worker |
