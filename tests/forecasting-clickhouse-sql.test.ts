import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const forecastingRoot = path.join(
  process.cwd(),
  'src/tools/athena_tools/tools/forecasting',
);

function readForecastingAsset(tool: string, file: string): string {
  return fs.readFileSync(path.join(forecastingRoot, tool, file), 'utf8');
}

const athenaRuntimeOrSql = new RegExp([
  'runAthenaQuery',
  'config\\.athena',
  '\\{\\{catalog\\}\\}',
  '\\{\\{database\\}\\}',
  '\\{\\{table\\}\\}',
  '\\{\\{forecast_catalog\\}\\}',
  '\\{\\{forecast_database\\}\\}',
  '\\{\\{forecast_table_sales_forecast\\}\\}',
  '\\{\\{forecasting_database\\}\\}',
  '\\{\\{sales_forecast_table\\}\\}',
  '\\bUNNEST\\b',
  '\\bVARCHAR\\b',
  '\\bjson_format\\b',
  '\\bfrom_iso8601_timestamp\\b',
].join('|'), 'i');

test('forecast catalog reads analytics.sales_forecast from ClickHouse', () => {
  const sqlPath = path.join(
    process.cwd(),
    'src/tools/athena_tools/tools/forecasting/list_sales_forecasts/query.sql',
  );
  const sql = fs.readFileSync(sqlPath, 'utf8');

  assert.match(sql, /FROM analytics\.sales_forecast AS f FINAL/);
  assert.match(sql, /has\(p\.company_ids, f\.company_id\)/);
  assert.doesNotMatch(sql, /\{\{catalog\}\}|\{\{forecasting_database\}\}|\{\{sales_forecast_table\}\}/);
});

test('manual forecast writes validate in ClickHouse and persist only through the NeonPanel Forecast API', () => {
  const register = readForecastingAsset('write_sales_forecast', 'register.ts');

  assert.match(register, /runClickHouseQuery/);
  assert.match(register, /FROM etl\.sku_dimensions/);
  assert.match(register, /upsertForecastRows/);
  assert.doesNotMatch(register, /insertClickHouseJsonEachRow|analytics\.sales_forecast|runAthenaQuery|Iceberg write/);

  for (const obsoleteAsset of ['query.sql', 'insert.sql', 'delete.sql', 'audit_insert.sql']) {
    assert.equal(
      fs.existsSync(path.join(forecastingRoot, 'write_sales_forecast', obsoleteAsset)),
      false,
    );
  }
});

for (const tool of [
  'get_sales_forecast_details',
  'compare_sales_forecast_scenarios',
]) {
  test(`${tool} executes through ClickHouse`, () => {
    const register = readForecastingAsset(tool, 'register.ts');

    assert.match(register, /runClickHouseQuery/);
    assert.doesNotMatch(register, athenaRuntimeOrSql);
  });

  for (const sqlFile of ['query.sql', 'query_grouped.sql']) {
    test(`${tool}/${sqlFile} uses production ClickHouse tables and dialect`, () => {
      const sql = readForecastingAsset(tool, sqlFile);

      assert.match(sql, /analytics\.sales_forecast\s+AS\s+\w+\s+FINAL/);
      assert.match(sql, /etl\.inventory_planning_snapshot/);
      // Product dimensions are sourced from the item-master catalog, not the planning snapshot.
      assert.match(sql, /etl\.sku_dimensions AS dim/);
      assert.match(sql, /coalesce\(nullIf\(dim\.brand, ''\), pil\.brand\)/);
      assert.match(sql, /has\(p\.company_ids,/);
      assert.doesNotMatch(sql, athenaRuntimeOrSql);
    });
  }
}

test('forecast detail SQL keeps ClickHouse CTE aliases and grouped horizon local', () => {
  const detailSql = readForecastingAsset('get_sales_forecast_details', 'query.sql');
  const groupedSql = readForecastingAsset('get_sales_forecast_details', 'query_grouped.sql');

  assert.match(detailSql, /FROM forecast_item_periods AS periods/);
  assert.doesNotMatch(detailSql, /max\(fp\.scenario_uuid\)/);
  assert.match(groupedSql, /toUInt32\(\{\{horizon_months\}\}\) AS horizon_months/);
  assert.match(groupedSql, /fp\.period_rank <= fp\.horizon_months/);
  assert.doesNotMatch(groupedSql, /fp\.period_rank <= p\.horizon_months/);
});

test('forecast details use current country fields from the item snapshot', () => {
  for (const sqlFile of ['query.sql', 'query_grouped.sql']) {
    const sql = readForecastingAsset('get_sales_forecast_details', sqlFile);

    assert.doesNotMatch(sql, /dim\.country\b/);
    assert.match(sql, /dim\.market_country_code/);
    assert.match(sql, /pil\.country AS country/);
  }
});

test('forecast comparisons keep totals separate by currency and prioritize recent periods', () => {
  const detailSql = readForecastingAsset('get_sales_forecast_details', 'query.sql');
  for (const sqlFile of ['query.sql', 'query_grouped.sql']) {
    const sql = readForecastingAsset('compare_sales_forecast_scenarios', sqlFile);

    assert.match(sql, /currency AS currency/);
    assert.match(sql, /ORDER BY (?:rows\.)?period DESC[\s\S]*LIMIT \{\{limit_top_n\}\}[\s\S]*ORDER BY latest_rows\.period ASC/);
  }

  const groupedDetails = readForecastingAsset('get_sales_forecast_details', 'query_grouped.sql');
  const groupedDetailsRegister = readForecastingAsset('get_sales_forecast_details', 'register.ts');
  assert.match(detailSql, /GROUP BY rows\.company_id, rows\.inventory_id, rows\.forecast_period, rows\.currency/);
  assert.match(detailSql, /GROUP BY periods\.company_id, periods\.inventory_id, periods\.currency/);
  assert.match(detailSql, /fp\.currency = ic\.currency/);
  assert.match(detailSql, /ap\.currency = ic\.currency/);
  assert.match(groupedDetails, /GROUP BY \{\{group_by_clause_base\}\}, t\.currency, fp\.forecast_period/);
  assert.match(groupedDetails, /GROUP BY \{\{group_by_clause_base\}\}, t\.currency, ap\.forecast_period/);
  assert.match(groupedDetails, /t\.currency AS currency/);
  assert.match(groupedDetailsRegister, /pe\.currency = g\.currency/);
  assert.match(groupedDetailsRegister, /ae\.currency = g\.currency/);
  assert.match(groupedDetails, /LIMIT \{\{limit_top_n\}\}[\s\S]*ORDER BY latest_rows\.period ASC/);
});

test('grouped forecast queries define the limited rows as a CTE', () => {
  for (const [tool, sqlFile] of [
    ['get_sales_forecast_details', 'query_grouped.sql'],
    ['compare_sales_forecast_scenarios', 'query_grouped.sql'],
  ]) {
    const sql = readForecastingAsset(tool, sqlFile);

    assert.match(sql, /latest_rows AS \([\s\S]*LIMIT \{\{limit_top_n\}\}\s*\)\s*SELECT \* FROM latest_rows/);
    assert.doesNotMatch(sql, /\)\s+AS latest_rows/);
  }
});

test('forecast run overrides accept UUIDs and slug identifiers', () => {
  const register = readForecastingAsset('run_sales_forecast_job', 'register.ts');
  const spec = JSON.parse(readForecastingAsset('run_sales_forecast_job', 'tool.json'));

  assert.match(register, /scenarioIdentifierPattern/);
  assert.match(spec.inputSchema.properties.scenario_uuids.items.pattern, /A-Za-z0-9/);
});

test('forecast writes count only inventory-validated rows', () => {
  const register = readForecastingAsset('write_sales_forecast', 'register.ts');
  const spec = JSON.parse(readForecastingAsset('write_sales_forecast', 'tool.json'));

  assert.match(register, /const accepted = items\.length - invalidRows\.length/);
  assert.match(register, /accepted: 0/);
  assert.match(spec.inputSchema.properties.reason.description, /not currently persisted/);
});

test('forecast generation implements and reports requested methods', () => {
  const engine = readForecastingAsset('generate_sales_forecast', 'forecast_engine.py');
  const spec = JSON.parse(readForecastingAsset('generate_sales_forecast', 'tool.json'));

  assert.match(engine, /'adgp_rwdr_plan':/);
  assert.match(engine, /'rwlt_plan': forecast_rwlt_monthly/);
  assert.match(engine, /result\['skipped_methods'\] = skipped_methods/);
  assert.match(spec.inputSchema.properties.forecast_config.properties.methods.description, /alias/);
});

test('forecast comparison SQL aliases nested subqueries and deduplicates per company', () => {
  for (const sqlFile of ['query.sql', 'query_grouped.sql']) {
    const sql = readForecastingAsset('compare_sales_forecast_scenarios', sqlFile);

    assert.match(sql, /SELECT filtered_items\.\*, row_number\(\) OVER/);
    assert.match(sql, /\) AS filtered_items\s+WHERE filtered_items\.dedup_rank = 1/);
    assert.match(sql, /\) AS ranked_items\s+CROSS JOIN params AS p/);
    assert.match(sql, /\) AS distinct_runs\s+\) AS ranked_runs/);
    assert.match(sql, /PARTITION BY pil\.company_id, coalesce\(pil\.sku/);
  }
});
