import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { buildQueryParams, withGetTool } from '../src/tools/athena_tools/tools/projects/search_neonpanel_project_url/register';

const sql = fs.readFileSync(
  path.join(__dirname, '../src/tools/athena_tools/tools/projects/search_neonpanel_project_url/query.sql'),
  'utf-8',
);

test('search_neonpanel_project_url reads etl.project_list in ClickHouse with bound parameters', () => {
  assert.match(sql, /FROM etl\.project_list/);
  assert.doesNotMatch(sql, /neonpanel_iceberg|app_tasks|\{\{/);
  for (const name of ['company_ids', 'search', 'project_name', 'project_ref_number', 'project_key', 'include_legacy_invoices']) {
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
    param_include_legacy_invoices: '0',
  });
});

test('field search passes only the given fields', () => {
  const params = buildQueryParams({ company_id: [5], project_ref_number: 'PO-12' });
  assert.equal(params.param_search, '');
  assert.equal(params.param_project_ref_number, 'PO-12');
  assert.equal(params.param_project_name, '');
});

test('legacy V1 invoices are excluded unless requested', () => {
  assert.match(sql, /\{include_legacy_invoices:UInt8\} = 1 OR project_type != 'Invoice'/);
  assert.match(sql, /np_doc_type,\s*np_doc_id/);
  assert.equal(buildQueryParams({ company_id: [5], search: 'x', include_legacy_invoices: true }).param_include_legacy_invoices, '1');
});

test('rows carry the MCP get tool that opens the document through the API', () => {
  // ClickHouse JSON returns UInt64 as strings
  assert.deepEqual(withGetTool({ company_id: '106', np_doc_type: 'bill', np_doc_id: '8178' }).get_tool, {
    tool: 'project_management_get_bill',
    arguments: { company_id: 106, bill_id: 8178 },
  });
  assert.deepEqual(withGetTool({ company_id: 106, np_doc_type: 'invoice', np_doc_id: 4798 }).get_tool, {
    tool: 'project_management_get_invoice',
    arguments: { company_id: 106, invoice_id: 4798 },
  });
  assert.equal(withGetTool({ company_id: 106, np_doc_type: 'legacyInvoice', np_doc_id: 58248 }).get_tool, null);
  assert.equal(withGetTool({ company_id: 106, np_doc_type: 'shipment', np_doc_id: null }).get_tool, null);
});
