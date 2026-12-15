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

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return walk(full);
    return /\.(ts|sql)$/.test(entry.name) ? [full] : [];
  });
}

test('no forecasting tool reads ClickHouse', () => {
  const clickHouse = /runClickHouseQuery|clients\/clickhouse|analytics\.sales_forecast|etl\.selected_sales_forecast|etl\.inventory_planning_snapshot|etl\.sku_dimensions/;
  const offenders = walk(forecastingRoot)
    .filter((file) => clickHouse.test(fs.readFileSync(file, 'utf8')))
    .map((file) => path.relative(process.cwd(), file));

  assert.deepEqual(offenders, []);
});

const forecastReads: Array<[string, string]> = [
  ['list_sales_forecasts', 'query.sql'],
  ['get_sales_forecast_details', 'query.sql'],
  ['compare_sales_forecast_scenarios', 'query.sql'],
  ['compare_sales_forecast_scenarios', 'query_grouped.sql'],
];

for (const [tool, sqlFile] of forecastReads) {
  test(`${tool}/${sqlFile} reads automatic forecasts from the lakehouse, company-scoped, without manual rows`, () => {
    const sql = readForecastingAsset(tool, sqlFile);
    const reads = sql.match(/FROM lh_marts\.sales_forecast_all AS f[\s\S]*?WHERE[\s\S]*?(?=\n\s*\)|\n\),)/g) ?? [];

    assert.ok(reads.length > 0, 'no lh_marts.sales_forecast_all read');
    for (const read of reads) {
      assert.match(read, /contains\(\{\{company_ids_array\}\}, f\.company_id\)/);
      // Manual forecasts come live from the NeonPanel Forecast API (register.ts).
      assert.match(read, /f\.dataset <> 'manual'|f\.dataset NOT IN \('manual', 'actual'\)|f\.dataset = 'actual'/);
    }
  });
}

test('forecast read tools take the item snapshot from inventory_planning_core with a company filter', () => {
  for (const [tool, sqlFile] of [
    ['get_sales_forecast_details', 'query.sql'],
    ['compare_sales_forecast_scenarios', 'items.sql'],
  ]) {
    const sql = readForecastingAsset(tool, sqlFile);
    assert.match(sql, /FROM lh_marts\.inventory_planning_core AS pil/);
    assert.match(sql, /contains\(\{\{company_ids_array\}\}, CAST\(pil\.company_id AS bigint\)\)/);
    assert.match(sql, /FROM lh_marts\.sku_dimensions AS d/);
    assert.match(sql, /coalesce\(nullif\(dim\.brand, ''\), pil\.brand\)/);
  }
});

test('forecast comparisons keep totals separate by currency and prioritize recent periods', () => {
  for (const sqlFile of ['query.sql', 'query_grouped.sql']) {
    const sql = readForecastingAsset('compare_sales_forecast_scenarios', sqlFile);

    assert.match(sql, /currency AS currency/);
    assert.match(sql, /GROUP BY [^;]*?(?:rows|b)\.period, (?:rows|b)\.currency\n/);
    assert.match(sql, /latest_rows AS \([\s\S]*ORDER BY period DESC[\s\S]*LIMIT \{\{limit_top_n\}\}\s*\)[\s\S]*ORDER BY latest_rows\.period ASC/);
  }
});

test('forecast comparison items are deduplicated per company, SKU and marketplace', () => {
  const sql = readForecastingAsset('compare_sales_forecast_scenarios', 'items.sql');

  assert.match(sql, /SELECT filtered_items\.\*, row_number\(\) OVER/);
  assert.match(sql, /\) AS filtered_items\s+WHERE filtered_items\.dedup_rank = 1/);
  assert.match(sql, /PARTITION BY pil\.company_id, coalesce\(pil\.sku/);
  for (const sqlFile of ['query.sql', 'query_grouped.sql']) {
    assert.match(readForecastingAsset('compare_sales_forecast_scenarios', sqlFile), /WITH items AS \(\n\{\{items_sql\}\}\n\)/);
  }
});

test('forecast run overrides accept UUIDs and slug identifiers', () => {
  const register = readForecastingAsset('run_sales_forecast_job', 'register.ts');
  const spec = JSON.parse(readForecastingAsset('run_sales_forecast_job', 'tool.json'));

  assert.match(register, /scenarioIdentifierPattern/);
  assert.match(spec.inputSchema.properties.scenario_uuids.items.pattern, /A-Za-z0-9/);
});

test('forecast generation implements and reports requested methods', () => {
  const engine = readForecastingAsset('generate_sales_forecast', 'forecast_engine.py');
  const spec = JSON.parse(readForecastingAsset('generate_sales_forecast', 'tool.json'));

  assert.match(engine, /'adgp_rwdr_plan':/);
  assert.match(engine, /'rwlt_plan': forecast_rwlt_monthly/);
  assert.match(engine, /result\['skipped_methods'\] = skipped_methods/);
  assert.match(spec.inputSchema.properties.forecast_config.properties.methods.description, /alias/);
});
