-- Search NeonPanel documents by name, reference number, or project key.
-- Table: etl.project_list (ClickHouse, hourly refresh over the app CDC views).
-- Since the Nov 2026 documents migration stage comes from the document itself and
-- project_url_path is already absolute: https://my.neonpanel.com/app/documents/{resource}?doc={ref}.
-- Parameters (ClickHouse query parameters, never interpolated):
--   {company_ids:Array(Int64)}  required
--   {search:String}             '' when not used: partial match on name, ref number or key
--   {project_name:String}       '' when not used: partial match on name
--   {project_ref_number:String} '' when not used: exact ref number
--   {project_key:String}        '' when not used: exact project key
SELECT
  company_id,
  project_type,
  stage,
  project_date,
  project_amount,
  project_key,
  project_name,
  project_ref_number,
  project_url_path,
  project_url_path AS project_url
FROM etl.project_list
WHERE has({company_ids:Array(Int64)}, toInt64(company_id))
  AND (
    ({search:String} != '' AND (
        positionCaseInsensitiveUTF8(coalesce(project_name, ''), {search:String}) > 0
        OR positionCaseInsensitiveUTF8(coalesce(project_ref_number, ''), {search:String}) > 0
        OR positionCaseInsensitiveUTF8(project_key, {search:String}) > 0
    ))
    OR ({search:String} = '' AND
        ({project_name:String} = '' OR positionCaseInsensitiveUTF8(coalesce(project_name, ''), {project_name:String}) > 0)
        AND ({project_ref_number:String} = '' OR project_ref_number = {project_ref_number:String})
        AND ({project_key:String} = '' OR project_key = {project_key:String})
    )
  )
ORDER BY project_date DESC
LIMIT 100
