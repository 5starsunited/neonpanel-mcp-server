import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { renderSqlTemplate } from '../src/tools/athena_tools/runtime/render-sql';
import { buildTemplateData, withGetTool } from '../src/tools/athena_tools/tools/projects/search_neonpanel_project_url/register';

const sql = fs.readFileSync(
  path.join(__dirname, '../src/tools/athena_tools/tools/projects/search_neonpanel_project_url/query.sql'),
  'utf-8',
);

test('search_neonpanel_project_url ports etl.project_list to Athena over lh_aurora', () => {
  assert.doesNotMatch(sql.replace(/--.*$/gm, ''), /etl\.project_list|lh_compat\.project_list|neonpanel_iceberg|app_tasks|\{[a-z_]+:[A-Za-z]/);
  for (const table of [
    'inventory_orders', 'invoices', 'invoices_v2', 'bills', 'inventory_shipments', 'inventory_adjustments',
    'amazon_awd_inbound_shipments', 'amazon_fba_inbound_shipments', 'amazon_sellers', 'inventory_assembly_orders',
    'document_stages', 'currency_rates', 'app_companies',
  ]) {
    assert.match(sql, new RegExp(`lh_aurora\\.${table}\\b`), `reads lh_aurora.${table}`);
  }
  // Soft-deleted Invoice V2 documents stay out, as in the ClickHouse app.invoices_v2 view.
  assert.match(sql, /i\.deleted_at IS NULL/);
  // Plain shipments only; AWD/FBA come through their own branches.
  assert.match(sql, /shp\.document_type IS NULL/);
  assert.match(sql, /np_doc_type,\s*np_doc_id/);
  // encodeURLComponent semantics from url_encode
  assert.match(sql, /replace\(replace\(replace\(url_encode\(CAST\(io\.order_id AS varchar\)\), '\+', '%20'\), '\*', '%2A'\), '%7E', '~'\)/);
});

test('every query branch is limited to the requested companies', () => {
  const rendered = renderSqlTemplate(sql, buildTemplateData({ company_id: [5, 106, 5], search: 'x' }));
  const branches = rendered.split(/UNION ALL/);
  assert.equal(branches.length, 9);
  for (const branch of branches) assert.match(branch, /company_id IN \(5, 106\)/);
  assert.match(rendered, /SELECT id AS company_id FROM lh_aurora\.app_companies WHERE id IN \(5, 106\)/);
  assert.doesNotMatch(rendered, /\{\{/);
});

test('general search ignores field filters and escapes input as string literals', () => {
  const data = buildTemplateData({ company_id: [5, 106], search: "o'brien", project_key: 'Bill-1' });
  assert.deepEqual(data, {
    company_ids: '5, 106',
    search: "'o''brien'",
    project_name: "''",
    project_ref_number: "''",
    project_key: "''",
    include_legacy_invoices: 'FALSE',
  });
  // A backslash is not an escape character in Trino; it stays literal.
  assert.equal(buildTemplateData({ company_id: [5], search: "a\\' OR 1=1 --" }).search, "'a\\'' OR 1=1 --'");
});

test('field search passes only the given fields', () => {
  const data = buildTemplateData({ company_id: [5], project_ref_number: 'PO-12' });
  assert.equal(data.search, "''");
  assert.equal(data.project_ref_number, "'PO-12'");
  assert.equal(data.project_name, "''");
});

test('legacy V1 invoices are excluded unless requested', () => {
  assert.match(sql, /WHERE \{\{include_legacy_invoices\}\} AND i\.company_id IN/);
  assert.equal(buildTemplateData({ company_id: [5], search: 'x', include_legacy_invoices: true }).include_legacy_invoices, 'TRUE');
});

test('rows carry the MCP get tool that opens the document through the API', () => {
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
