-- Search NeonPanel documents by name, reference number, or project key (Athena / lakehouse).
-- project_list below is the Athena port of the ClickHouse etl.project_list
-- (clickhouse_etl clickhouse/dimensions/project_list.sql) over the lh_aurora CDC copies, computed per
-- query for the requested companies only. lh_compat.project_list is NOT used: it is the older
-- app_tasks-based port (process/task URLs, no InvoiceV2 rows, no np_doc_type/np_doc_id).
-- Since the Nov 2026 documents migration stage comes from the document itself and
-- project_url_path is absolute: https://my.neonpanel.com/app/documents/{resource}?doc={ref}.
-- Template values (built in register.ts, user strings as escaped literals):
--   {{company_ids}}               bigint list, required
--   {{search}}                    '' when not used: partial match on name, ref number or key
--   {{project_name}}              '' when not used: partial match on name
--   {{project_ref_number}}        '' when not used: exact ref number
--   {{project_key}}               '' when not used: exact project key
--   {{include_legacy_invoices}}   TRUE to include V1 invoices (no link; not served by API 1.3.0)
-- np_doc_type/np_doc_id identify the document in the NeonPanel API (the id the
-- project_management_get_* tools take); legacyInvoice ids are not valid in the API.
-- URLs: replace(replace(replace(url_encode(x), '+', '%20'), '*', '%2A'), '%7E', '~') reproduces ClickHouse
-- encodeURLComponent (Trino url_encode writes a space as '+', keeps '*' and encodes '~').
WITH
companies AS (
    SELECT id AS company_id FROM lh_aurora.app_companies WHERE id IN ({{company_ids}})
),
full_project_list AS (
    SELECT io.company_id AS company_id,
        'InventoryOrder' AS project_type,
        COALESCE(ds.name, 'Undefined') AS stage,
        CAST(COALESCE(CAST(io.po_date AS timestamp), io.deposit_payment_date) AS date) AS project_date,
        CAST(io.total_amount AS double) * COALESCE(CAST(cr.rate AS double), 1) AS project_amount,
        'InventoryOrder-' || CAST(io.id AS varchar) AS project_key,
        COALESCE(io.name, io.order_id) AS project_name,
        COALESCE(io.order_id, 'n/a/') AS project_ref_number,
        CASE WHEN io.order_id IS NULL THEN NULL ELSE 'https://my.neonpanel.com/app/documents/inventory?doc=' || replace(replace(replace(url_encode(CAST(io.order_id AS varchar)), '+', '%20'), '*', '%2A'), '%7E', '~') END AS project_url_path,
        'inventoryOrder' AS np_doc_type,
        io.id AS np_doc_id
    FROM lh_aurora.inventory_orders io
    LEFT JOIN lh_aurora.document_stages ds ON ds.company_id = io.company_id AND ds.type = 'inventoryOrder' AND ds.slug = io.stage
    LEFT JOIN lh_aurora.currency_rates cr ON cr.currency = COALESCE(io.currency, 'USD')
        AND CAST(cr."date" AS timestamp) = COALESCE(CAST(io.po_date AS timestamp), io.deposit_payment_date)
    WHERE io.company_id IN ({{company_ids}})

    -- Legacy Amazon invoices (invoices, v1): no stage or document page, so stage is 'Undefined'
    -- and the URL is NULL. np_doc_type 'legacyInvoice' lets NeonPanel open them its own way.
    UNION ALL
    SELECT i.company_id,
        'Invoice', 'Undefined',
        i.transaction_date,
        CAST(i.cogs AS double) * COALESCE(CAST(cr.rate AS double), 1),
        'Invoice-' || CAST(i.id AS varchar),
        COALESCE(i.name, 'n/a'), COALESCE(i.ref_number, 'n/a/'),
        CAST(NULL AS varchar),
        'legacyInvoice', i.id
    FROM lh_aurora.invoices i
    LEFT JOIN lh_aurora.currency_rates cr ON cr.currency = i.currency AND cr."date" = i.transaction_date
    WHERE {{include_legacy_invoices}} AND i.company_id IN ({{company_ids}})

    UNION ALL
    SELECT i.company_id,
        'InvoiceV2', COALESCE(ds.name, 'Undefined'),
        i.start_date,
        CAST(i.main_cogs_amount AS double),
        'InvoiceV2-' || CAST(i.id AS varchar),
        COALESCE(i.name, 'n/a'), COALESCE(i.ref_number, 'n/a/'),
        CASE WHEN i.ref_number IS NULL THEN NULL
             WHEN i.source = 'amazon' THEN 'https://my.neonpanel.com/app/documents/invoices/amazon?doc=' || replace(replace(replace(url_encode(CAST(i.ref_number AS varchar)), '+', '%20'), '*', '%2A'), '%7E', '~')
             WHEN i.source = 'shopify' THEN 'https://my.neonpanel.com/app/documents/invoices/shopify?doc=' || replace(replace(replace(url_encode(CAST(i.ref_number AS varchar)), '+', '%20'), '*', '%2A'), '%7E', '~')
             ELSE 'https://my.neonpanel.com/app/documents/invoices?doc=' || replace(replace(replace(url_encode(CAST(i.ref_number AS varchar)), '+', '%20'), '*', '%2A'), '%7E', '~') END,
        'invoice', i.id
    FROM lh_aurora.invoices_v2 i
    LEFT JOIN lh_aurora.document_stages ds ON ds.company_id = i.company_id AND ds.slug = i.stage
        AND ds.type = CASE WHEN i.source = 'amazon' THEN 'amazonInvoice' WHEN i.source = 'shopify' THEN 'shopifyInvoice' ELSE 'manualInvoice' END
    WHERE i.source IN ('manual', 'amazon', 'shopify')
      AND i.deleted_at IS NULL
      AND i.company_id IN ({{company_ids}})

    UNION ALL
    SELECT b.company_id,
        'Bill', COALESCE(ds.name, 'Undefined'),
        b."date",
        CAST(b.main_amount AS double),
        'Bill-' || CAST(b.id AS varchar),
        COALESCE(b.name, 'n/a'), COALESCE(b.ref_number, 'n/a/'),
        CASE WHEN b.ref_number IS NULL THEN NULL ELSE 'https://my.neonpanel.com/app/documents/bills-expenses?doc=' || replace(replace(replace(url_encode(CAST(b.ref_number AS varchar)), '+', '%20'), '*', '%2A'), '%7E', '~') END,
        'bill', b.id
    FROM lh_aurora.bills b
    LEFT JOIN lh_aurora.document_stages ds ON ds.company_id = b.company_id AND ds.type = 'bill' AND ds.slug = b.stage
    WHERE b.company_id IN ({{company_ids}})

    UNION ALL
    SELECT shp.company_id,
        'Shipment', COALESCE(ds.name, 'Undefined'),
        CAST(shp.shipped_at AS date),
        0e0,
        'Shipment-' || CAST(shp.id AS varchar),
        COALESCE(shp.name, 'n/a'), COALESCE(shp.ref_number, 'n/a/'),
        CASE WHEN shp.ref_number IS NULL THEN NULL ELSE 'https://my.neonpanel.com/app/documents/shipments?doc=' || replace(replace(replace(url_encode(CAST(shp.ref_number AS varchar)), '+', '%20'), '*', '%2A'), '%7E', '~') END,
        'shipment', shp.id
    FROM lh_aurora.inventory_shipments shp
    LEFT JOIN lh_aurora.document_stages ds ON ds.company_id = shp.company_id AND ds.type = 'shipment' AND ds.slug = shp.stage
    WHERE shp.document_type IS NULL
      AND shp.company_id IN ({{company_ids}})

    UNION ALL
    SELECT adj.company_id,
        'Adjustment', COALESCE(ds.name, 'Undefined'),
        adj.transaction_date,
        0e0,
        'Adjustment-' || CAST(adj.id AS varchar),
        COALESCE(adj.name, 'n/a'), COALESCE(adj.ref_number, 'n/a'),
        CASE WHEN adj.ref_number IS NULL THEN NULL ELSE 'https://my.neonpanel.com/app/documents/invoices/adjustments?doc=' || replace(replace(replace(url_encode(CAST(adj.ref_number AS varchar)), '+', '%20'), '*', '%2A'), '%7E', '~') END,
        'adjustment', adj.id
    FROM lh_aurora.inventory_adjustments adj
    LEFT JOIN lh_aurora.document_stages ds ON ds.company_id = adj.company_id AND ds.type = 'adjustment' AND ds.slug = adj.stage
    WHERE adj.company_id IN ({{company_ids}})

    -- Amazon inbound shipments are inventory_shipments rows that point to AWD/FBA via
    -- document_type/document_id; stage and owner live on the inventory_shipments row.
    UNION ALL
    SELECT awd.company_id,
        'AwdInboundShipment', COALESCE(ds.name, 'Undefined'),
        CAST(awd.shipped_at AS date),
        0e0,
        'AwdInboundShipment-' || CAST(awd.id AS varchar),
        COALESCE(awd.awd_order_id, 'n/a'), COALESCE(awd.amazon_shipment_id, 'n/a'),
        CASE WHEN shp.ref_number IS NULL THEN NULL ELSE 'https://my.neonpanel.com/app/documents/shipments/amazon?doc=' || replace(replace(replace(url_encode(CAST(shp.ref_number AS varchar)), '+', '%20'), '*', '%2A'), '%7E', '~') END,
        'shipment', shp.id
    FROM lh_aurora.amazon_awd_inbound_shipments awd
    INNER JOIN lh_aurora.inventory_shipments shp ON shp.document_id = awd.id AND shp.document_type LIKE '%AwdInboundShipment'
    LEFT JOIN lh_aurora.document_stages ds ON ds.company_id = shp.company_id AND ds.type = 'amazonShipment' AND ds.slug = shp.stage
    WHERE awd.company_id IN ({{company_ids}})

    UNION ALL
    SELECT s.company_id,
        'FbaInboundShipment', COALESCE(ds.name, 'Undefined'),
        fba."date",
        0e0,
        'FbaInboundShipment-' || CAST(fba.id AS varchar),
        COALESCE(fba.name, 'n/a'), COALESCE(fba.amazon_shipment_id, 'n/a'),
        CASE WHEN shp.ref_number IS NULL THEN NULL ELSE 'https://my.neonpanel.com/app/documents/shipments/amazon?doc=' || replace(replace(replace(url_encode(CAST(shp.ref_number AS varchar)), '+', '%20'), '*', '%2A'), '%7E', '~') END,
        'shipment', shp.id
    FROM lh_aurora.amazon_fba_inbound_shipments fba
    INNER JOIN lh_aurora.inventory_shipments shp ON shp.document_id = fba.id AND shp.document_type LIKE '%FbaInboundShipment'
    LEFT JOIN lh_aurora.document_stages ds ON ds.company_id = shp.company_id AND ds.type = 'amazonShipment' AND ds.slug = shp.stage
    LEFT JOIN lh_aurora.amazon_sellers s ON s.id = fba.seller_id
    WHERE s.company_id IN ({{company_ids}})

    UNION ALL
    SELECT ao.company_id,
        'AssemblyOrder', COALESCE(ds.name, 'Undefined'),
        ao.assembled_at,
        0e0,
        'AssemblyOrder-' || CAST(ao.id AS varchar),
        COALESCE(ao.name, 'n/a'), COALESCE(ao.ref_number, 'n/a'),
        CASE WHEN ao.ref_number IS NULL THEN NULL ELSE 'https://my.neonpanel.com/app/documents/inventory/assembly?doc=' || replace(replace(replace(url_encode(CAST(ao.ref_number AS varchar)), '+', '%20'), '*', '%2A'), '%7E', '~') END,
        'assemblyOrder', ao.id
    FROM lh_aurora.inventory_assembly_orders ao
    LEFT JOIN lh_aurora.document_stages ds ON ds.company_id = ao.company_id AND ds.type = 'assemblyOrder' AND ds.slug = ao.stage
    WHERE ao.company_id IN ({{company_ids}})
),
project_list AS (
    SELECT fpl.*
    FROM full_project_list fpl
    INNER JOIN companies c ON c.company_id = fpl.company_id
)
SELECT
  company_id,
  project_type,
  stage,
  CAST(project_date AS varchar) AS project_date,
  project_amount,
  project_key,
  project_name,
  project_ref_number,
  project_url_path,
  project_url_path AS project_url,
  np_doc_type,
  np_doc_id
FROM project_list
WHERE (
    ({{search}} <> '' AND (
        strpos(lower(coalesce(project_name, '')), lower({{search}})) > 0
        OR strpos(lower(coalesce(project_ref_number, '')), lower({{search}})) > 0
        OR strpos(lower(project_key), lower({{search}})) > 0
    ))
    OR ({{search}} = '' AND
        ({{project_name}} = '' OR strpos(lower(coalesce(project_name, '')), lower({{project_name}})) > 0)
        AND ({{project_ref_number}} = '' OR project_ref_number = {{project_ref_number}})
        AND ({{project_key}} = '' OR project_key = {{project_key}})
    )
  )
ORDER BY project_date DESC
LIMIT 100
