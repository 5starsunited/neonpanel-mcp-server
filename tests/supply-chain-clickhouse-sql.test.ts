import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const supplyChainRoot = path.join(
  process.cwd(),
  'src/tools/athena_tools/tools/supply_chain',
);

const forecastTools = [
  'analyze_sales_velocity',
  'list_fba_replenishment_candidates',
  'list_po_placement_candidates',
];

const clickHouseSql = new RegExp([
  'analytics\\.sales_forecast',
  '\\betl\\.',
  '\\bFINAL\\b',
  '\\bQUALIFY\\b',
  '\\btoFloat64\\(',
  '\\btoInt64(OrNull)?\\(',
  '\\btoUInt64\\(',
  '\\bhas\\(',
  '\\bempty\\(',
  '\\barraySlice\\(',
  '\\barrayElement\\(',
  '\\bifNotFinite\\(',
  "'Array\\(",
  'Nullable\\(',
].join('|'));

for (const tool of forecastTools) {
  test(`${tool} executes through the lakehouse`, () => {
    const register = fs.readFileSync(path.join(supplyChainRoot, tool, 'register.ts'), 'utf8');

    assert.match(register, /runLakehouseQuery/);
    assert.doesNotMatch(register, /runClickHouseQuery|clients\/clickhouse/);
    // Athena returns 200 rows unless asked for more; the tools return up to their limit.
    assert.match(register, /runLakehouseQuery\(query, Math\.min\(\d+, limit\)\)/);
  });

  test(`${tool} SQL reads the lakehouse snapshot and selected forecast in Trino dialect`, () => {
    const sql = fs.readFileSync(path.join(supplyChainRoot, tool, 'query.sql'), 'utf8');

    assert.match(sql, /FROM lh_marts\.inventory_planning_core AS pil/);
    // manual forecast first, else the newest automatic run, current and later months only
    assert.match(sql, /FROM lh_marts\.selected_sales_forecast AS f\s+CROSS JOIN params AS p\s+WHERE contains\(p\.company_ids, f\.company_id\)/);
    assert.doesNotMatch(sql.replace(/--.*$/gm, ''), clickHouseSql);
  });
}

const bomTools = [
  {
    name: 'list_bom_planning_items',
    source: 'lh_marts.inventory_planning_bom',
    requiredFields: [
      'planning_source',
      'buildable_from_components_units',
      'binding_component_sku',
      'effective_available_units',
      'days_of_cover_incl_components',
      'cumulative_lead_time_days',
      'assembly_shortfall_units_actual',
    ],
  },
  {
    name: 'list_component_buy_plan',
    source: 'lh_marts.inventory_planning_component_plan',
    requiredFields: [
      'has_inventory_item',
      'dependent_actual_daily_units',
      'net_requirement_units_actual',
      'net_requirement_units_plan',
      // net_requirement_units_plan is derived from the combined forecast, so the
      // tool must return it rather than dependent demand alone.
      'total_plan_units_arr',
    ],
  },
];

for (const tool of bomTools) {
  test(`${tool.name} delegates BOM planning calculations to its serving view`, () => {
    const register = fs.readFileSync(path.join(supplyChainRoot, tool.name, 'register.ts'), 'utf8');
    const sql = fs.readFileSync(path.join(supplyChainRoot, tool.name, 'query.sql'), 'utf8');

    assert.match(register, /runLakehouseQuery/);
    assert.doesNotMatch(register, /runClickHouseQuery/);
    assert.match(sql, new RegExp(tool.source.replaceAll('.', '\\.')));
    for (const field of tool.requiredFields) assert.match(sql, new RegExp(`\\b${field}\\b`));
    assert.doesNotMatch(sql, /lead_time_days\s*\+\s*component/i);
    assert.doesNotMatch(sql, /wip_total_ordered_quantity/i);
    assert.doesNotMatch(sql, /product_type\s*=\s*'Assembly'/i);
  });
}