import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { buildQueryParams } from '../src/tools/athena_tools/tools/projects/search_neonpanel_project_url/register';

const sql = fs.readFileSync(
  path.join(__dirname, '../src/tools/athena_tools/tools/projects/search_neonpanel_project_url/query.sql'),
  'utf-8',
);

test('search_neonpanel_project_url reads etl.project_list in ClickHouse with bound parameters', () => {
  assert.match(sql, /FROM etl\.project_list/);
  assert.doesNotMatch(sql, /neonpanel_iceberg|app_tasks|\{\{/);
  for (const name of ['company_ids', 'search', 'project_name', 'project_ref_number', 'project_key']) {
    assert.match(sql, new RegExp(`\\{${name}:`));
  }
});

test('general search ignores field filters and never splices input into SQL', () => {
  const params = buildQueryParams({ company_id: [5, 106], search: "o'brien", project_key: 'Bill-1' });
  assert.deepEqual(params, {
    param_company_ids: '[5,106]',
    param_search: "o'brien",
    param_project_name: '',
    param_project_ref_number: '',
    param_project_key: '',
  });
});

test('field search passes only the given fields', () => {
  const params = buildQueryParams({ company_id: [5], project_ref_number: 'PO-12' });
  assert.equal(params.param_search, '');
  assert.equal(params.param_project_ref_number, 'PO-12');
  assert.equal(params.param_project_name, '');
});
