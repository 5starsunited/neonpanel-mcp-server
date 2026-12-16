-- Glue database for Delivery Monitor (Iceberg, written through Athena by the
-- etl/delivery_monitor worker in clickhouse_etl and by the delivery_monitor_* MCP tools).
-- Replaces ClickHouse analytics.dm_* (clickhouse_etl migrations 0109-0112). See README.md.
CREATE DATABASE IF NOT EXISTS delivery_monitor_iceberg
COMMENT 'Delivery Monitor: append-only versioned rows, see athena_ddl/delivery_monitor_state/README.md'
LOCATION 's3://etl-glue-amazon-ads-prod-preprocessbucketreports6-1w0usrm0kq0j7/aws_etl/delivery_monitor_iceberg/delivery_monitor_iceberg/'
