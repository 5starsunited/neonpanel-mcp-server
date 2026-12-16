-- List RYG thresholds (Athena): system defaults + company overrides.
--
-- Source: the ba_ryg_thresholds Iceberg state table, reduced to the latest active
-- version per (coalesce(company_id, 0), tool, signal_group, metric, color) by
-- the thresholds_source_sql subquery (see latestStateSql in _state.ts).
--
-- is_override = 1 when the row carries a company_id (company_id IS NULL marks
-- a system default). Flags and timestamps keep the shape the ClickHouse
-- implementation published (0/1 and 'YYYY-MM-DD hh:mm:ss.fff').
SELECT
    t.company_id AS company_id,
    CAST(t.company_id IS NOT NULL AS integer) AS is_override,
    t.tool AS tool,
    t.signal_group AS signal_group,
    t.metric AS metric,
    t.color AS color,
    t.threshold_value AS threshold_value,
    t.signal_code AS signal_code,
    t.signal_description AS signal_description,
    format_datetime(t.updated_at, 'yyyy-MM-dd HH:mm:ss.SSS') AS updated_at
FROM {{thresholds_source_sql}} AS t
WHERE (t.company_id = {{company_id_sql}} OR ({{include_defaults}} AND t.company_id IS NULL))
  AND ({{tool_filter_sql}})
ORDER BY
    t.tool,
    t.signal_group,
    t.metric,
    t.color,
    t.company_id NULLS LAST
LIMIT {{limit}}
