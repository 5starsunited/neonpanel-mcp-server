import { GetObjectCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { DuckDBInstance } from '@duckdb/node-api';
import { createAssumeRoleCredentialsProvider } from './aws-credentials';
import { config } from '../config';
import { AppError } from '../lib/errors';

export type LakehouseMonthRange = { start: string; end: string };

export type LakehouseQueryOptions = {
  query: string;
  companyIds: number[];
  months: LakehouseMonthRange;
  includeNextPostingMonth?: boolean;
  expectedSnapshotAt?: string;
  maxWaitMs?: number;
  maxRows?: number;
};

export type LakehouseQueryResult = {
  query: string;
  columns: Array<{ name: string }>;
  rows: Array<Record<string, unknown>>;
};

type PreparedTable =
  | 'amazon_profitability'
  | 'amazon_profitability_exceptions'
  | 'amazon_profitability_checks';

type S3Location = { bucket: string; root: string };
export type PreparedSnapshot = { snapshotId: string; snapshotAt: string };

const EMPTY_SOURCES: Record<PreparedTable, string> = {
  amazon_profitability: `(
    SELECT
      CAST(NULL AS TIMESTAMP) AS snapshot_at,
      CAST(NULL AS BIGINT) AS company_id,
      CAST(NULL AS VARCHAR) AS amount_view,
      CAST(NULL AS INTEGER) AS is_profitability,
      CAST(NULL AS DATE) AS transaction_date,
      CAST(NULL AS VARCHAR) AS channel,
      CAST(NULL AS VARCHAR) AS fulfilment_channel,
      CAST(NULL AS VARCHAR) AS brand,
      CAST(NULL AS VARCHAR) AS product_family,
      CAST(NULL AS VARCHAR) AS sku,
      CAST(NULL AS VARCHAR) AS child_asin,
      CAST(NULL AS VARCHAR) AS parent_asin,
      CAST(NULL AS VARCHAR) AS title,
      CAST(NULL AS VARCHAR) AS marketplace,
      CAST(NULL AS VARCHAR) AS marketplace_country,
      CAST(NULL AS VARCHAR) AS marketplace_id,
      CAST(NULL AS BIGINT) AS inventory_id,
      CAST(NULL AS VARCHAR) AS currency,
      CAST(NULL AS DOUBLE) AS currency_rate,
      CAST(NULL AS VARCHAR) AS document_type,
      CAST(NULL AS VARCHAR) AS document_id,
      CAST(NULL AS VARCHAR) AS fee_type,
      CAST(NULL AS VARCHAR) AS allocation_method,
      CAST(NULL AS DOUBLE) AS main_amount,
      CAST(NULL AS DOUBLE) AS net_revenue,
      CAST(NULL AS DOUBLE) AS sales_product,
      CAST(NULL AS DOUBLE) AS sales_shipping_gift_wrap,
      CAST(NULL AS DOUBLE) AS refunded_amount,
      CAST(NULL AS DOUBLE) AS promo_discounts,
      CAST(NULL AS DOUBLE) AS reimbursments,
      CAST(NULL AS DOUBLE) AS cogs,
      CAST(NULL AS DOUBLE) AS gross_margin_cm1,
      CAST(NULL AS DOUBLE) AS amazon_fees,
      CAST(NULL AS DOUBLE) AS amazon_referral_fees,
      CAST(NULL AS DOUBLE) AS fba_fulfilment_fees,
      CAST(NULL AS DOUBLE) AS amazon_other_fees,
      CAST(NULL AS DOUBLE) AS contribution_margin_2_cm2,
      CAST(NULL AS DOUBLE) AS amazon_ads,
      CAST(NULL AS DOUBLE) AS ads_expenses_paid_by_card,
      CAST(NULL AS DOUBLE) AS contribution_margin_3_cm3,
      CAST(NULL AS DOUBLE) AS fulfilment_cost,
      CAST(NULL AS DOUBLE) AS fba_storage_fee,
      CAST(NULL AS DOUBLE) AS three_pl_storage_fee,
      CAST(NULL AS DOUBLE) AS forwarding_services,
      CAST(NULL AS DOUBLE) AS other_expenses,
      CAST(NULL AS DOUBLE) AS operating_expenses_other,
      CAST(NULL AS DOUBLE) AS net_income,
      CAST(NULL AS DOUBLE) AS margin_before_ads,
      CAST(NULL AS DOUBLE) AS net_sold_units,
      CAST(NULL AS DOUBLE) AS sold_units,
      CAST(NULL AS DOUBLE) AS refunded_units,
      CAST(NULL AS DOUBLE) AS ppc_sales,
      CAST(NULL AS DOUBLE) AS organic_sales
    WHERE false
  )`,
  amazon_profitability_exceptions: `(
    SELECT CAST(NULL AS BIGINT) AS company_id, CAST(NULL AS VARCHAR) AS issue_date
    WHERE false
  )`,
  amazon_profitability_checks: `(
    SELECT
      CAST(NULL AS TIMESTAMP) AS snapshot_at,
      CAST(NULL AS BIGINT) AS violations
    WHERE false
  )`,
};

let duckDbInstancePromise: Promise<DuckDBInstance> | undefined;
let s3Client: S3Client | undefined;

export async function runLakehouseQuery(
  options: LakehouseQueryOptions,
): Promise<LakehouseQueryResult> {
  const maxRows = Math.max(1, Math.min(10_000, options.maxRows ?? 200));
  const maxWaitMs = options.maxWaitMs ?? 120_000;
  const location = parsePreparedS3Root(config.lakehouse.preparedS3Root);
  const months = expandMonths(options.months);
  const companyIds = validateCompanyIds(options.companyIds);
  const snapshot = await readCurrentSnapshot(location);
  assertExpectedSnapshotAt(snapshot, options.expectedSnapshotAt);

  const sources = await resolveSources(
    location,
    snapshot,
    companyIds,
    months,
    options.query,
    options.includeNextPostingMonth,
  );
  const query = rewriteSources(options.query, sources);
  const instance = await getDuckDBInstance(location);
  const connection = await instance.connect();
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    connection.interrupt();
  }, maxWaitMs);

  try {
    const result = await connection.run(query);
    try {
      if (timedOut) {
        throw queryTimeoutError(maxWaitMs);
      }

      const rows = await result.getRowObjectsJson();
      assertSnapshotMatchesManifest(rows, snapshot);
      return {
        query: options.query,
        columns: result.columnNames().map((name) => ({ name })),
        rows: rows.slice(0, maxRows),
      };
    } finally {
      result.closeSync();
    }
  } catch (error) {
    if (timedOut) throw queryTimeoutError(maxWaitMs);
    throw error;
  } finally {
    clearTimeout(timeout);
    connection.disconnectSync();
  }
}

export function buildPreparedCompanyPrefix(
  root: string,
  snapshotId: string,
  table: Exclude<PreparedTable, 'amazon_profitability_checks'>,
  companyId: number,
): string {
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(snapshotId)) {
    throw new AppError('Prepared Parquet reads require a valid snapshot ID.', {
      status: 400,
      code: 'invalid_lakehouse_snapshot_id',
    });
  }
  if (!Number.isSafeInteger(companyId) || companyId <= 0) {
    throw new AppError('Prepared Parquet reads require positive company IDs.', {
      status: 400,
      code: 'invalid_lakehouse_company_scope',
    });
  }
  return `${root.replace(/\/+$/, '')}/snapshots/${snapshotId}/${table}/company_id=${companyId}/`;
}

function parsePreparedS3Root(root: string | undefined): S3Location {
  if (!root || root.trim().length === 0) {
    throw new AppError('The prepared Lakehouse Parquet root is not configured.', {
      status: 503,
      code: 'lakehouse_prepared_parquet_not_configured',
    });
  }

  const normalized = root.trim().replace(/\/+$/, '');
  const match = /^s3:\/\/([^/]+)\/prepared\/lh_marts$/.exec(normalized);
  if (!match) {
    throw new AppError(
      'The DuckDB root must be the prepared/lh_marts S3 prefix; Iceberg and raw prefixes are not supported.',
      {
        status: 500,
        code: 'invalid_lakehouse_prepared_root',
      },
    );
  }

  return { bucket: match[1], root: normalized };
}

function validateCompanyIds(companyIds: number[]): number[] {
  const unique = Array.from(new Set(companyIds));
  if (
    unique.length === 0 ||
    unique.length > 100 ||
    unique.some((id) => !Number.isSafeInteger(id) || id <= 0)
  ) {
    throw new AppError('Prepared Parquet reads require 1 to 100 authorized company IDs.', {
      status: 400,
      code: 'invalid_lakehouse_company_scope',
    });
  }
  return unique;
}

function expandMonths(range: LakehouseMonthRange): string[] {
  const pattern = /^\d{4}-(0[1-9]|1[0-2])$/;
  if (!pattern.test(range.start) || !pattern.test(range.end) || range.start > range.end) {
    throw new AppError('Prepared Parquet reads require an ordered YYYY-MM month range.', {
      status: 400,
      code: 'invalid_lakehouse_month_scope',
    });
  }

  const months: string[] = [];
  let year = Number(range.start.slice(0, 4));
  let month = Number(range.start.slice(5, 7));
  const endYear = Number(range.end.slice(0, 4));
  const endMonth = Number(range.end.slice(5, 7));
  while (year < endYear || (year === endYear && month <= endMonth)) {
    months.push(`${year}-${String(month).padStart(2, '0')}`);
    month += 1;
    if (month === 13) {
      year += 1;
      month = 1;
    }
  }
  if (months.length > 25) {
    throw new AppError('Prepared Parquet reads are limited to 25 calendar months.', {
      status: 400,
      code: 'lakehouse_month_scope_too_large',
    });
  }
  return months;
}

async function resolveSources(
  location: S3Location,
  snapshot: PreparedSnapshot,
  companyIds: number[],
  months: string[],
  query: string,
  includeNextPostingMonth = false,
): Promise<Record<PreparedTable, string>> {
  const references = {
    amazon_profitability: /\blh_marts\.amazon_profitability\b/.test(query),
    amazon_profitability_exceptions: /\blh_marts\.amazon_profitability_exceptions\b/.test(query),
    amazon_profitability_checks: /\blh_marts\.amazon_profitability_checks\b/.test(query),
  };
  const sources = { ...EMPTY_SOURCES };

  if (references.amazon_profitability) {
    // Storage is billed in arrears. Only the facts need one extra partition.
    const [year, month] = months[months.length - 1].split('-').map(Number);
    const nextMonth = month === 12 ? `${year + 1}-01` : `${year}-${String(month + 1).padStart(2, '0')}`;
    const files = await listCompanyMonthFiles(
      location,
      snapshot.snapshotId,
      'amazon_profitability',
      companyIds,
      includeNextPostingMonth ? [...months, nextMonth] : months,
    );
    sources.amazon_profitability = parquetSource(files, EMPTY_SOURCES.amazon_profitability);
  }
  if (references.amazon_profitability_exceptions) {
    const files = await listCompanyMonthFiles(
      location,
      snapshot.snapshotId,
      'amazon_profitability_exceptions',
      companyIds,
      months,
    );
    sources.amazon_profitability_exceptions = parquetSource(
      files,
      EMPTY_SOURCES.amazon_profitability_exceptions,
    );
  }
  if (references.amazon_profitability_checks) {
    sources.amazon_profitability_checks = parquetSource(
      [`${location.root}/snapshots/${snapshot.snapshotId}/amazon_profitability_checks/data.parquet`],
      EMPTY_SOURCES.amazon_profitability_checks,
    );
  }

  return sources;
}

async function listCompanyMonthFiles(
  location: S3Location,
  snapshotId: string,
  table: Exclude<PreparedTable, 'amazon_profitability_checks'>,
  companyIds: number[],
  months: string[],
): Promise<string[]> {
  const client = getS3Client();
  const requestedMonths = new Set(months);
  const companyFiles = await Promise.all(
    companyIds.map(async (companyId) => {
      const prefix = buildPreparedCompanyPrefix(location.root, snapshotId, table, companyId)
        .slice(`s3://${location.bucket}/`.length);
      const files: string[] = [];
      const filesPerMonth = new Map<string, number>();
      let continuationToken: string | undefined;

      do {
        const page = await client.send(
          new ListObjectsV2Command({
            Bucket: location.bucket,
            Prefix: prefix,
            ContinuationToken: continuationToken,
          }),
        );
        for (const object of page.Contents ?? []) {
          const key = object.Key;
          if (!key || !key.endsWith('.parquet')) continue;
          const partition = /(?:^|\/)company_id=(\d+)\/month=(\d{4}-\d{2})\//.exec(key);
          if (!partition || Number(partition[1]) !== companyId || !requestedMonths.has(partition[2])) {
            continue;
          }
          const fileCount = (filesPerMonth.get(partition[2]) ?? 0) + 1;
          filesPerMonth.set(partition[2], fileCount);
          if (fileCount > 1) {
            throw new AppError('A prepared company/month partition contains multiple Parquet files.', {
              status: 503,
              code: 'lakehouse_prepared_partition_not_compacted',
              details: { table, companyId, month: partition[2] },
            });
          }
          files.push(`s3://${location.bucket}/${key}`);
        }
        continuationToken = page.NextContinuationToken;
      } while (continuationToken);

      return files;
    }),
  );
  return companyFiles.flat();
}

async function readCurrentSnapshot(location: S3Location): Promise<PreparedSnapshot> {
  const response = await getS3Client().send(
    new GetObjectCommand({
      Bucket: location.bucket,
      Key: `${location.root.slice(`s3://${location.bucket}/`.length)}/current.json`,
    }),
  );
  const body = await response.Body?.transformToString();
  if (!body) {
    throw new AppError('The prepared Lakehouse current-snapshot manifest is empty.', {
      status: 503,
      code: 'lakehouse_snapshot_manifest_empty',
    });
  }

  return parsePreparedSnapshotManifest(body);
}

export function parsePreparedSnapshotManifest(body: string): PreparedSnapshot {
  let manifest: unknown;
  try {
    manifest = JSON.parse(body);
  } catch (error) {
    throw new AppError('The prepared Lakehouse current-snapshot manifest is invalid JSON.', {
      status: 502,
      code: 'invalid_lakehouse_snapshot_manifest',
      details: error,
    });
  }
  if (!manifest || typeof manifest !== 'object') {
    throw new AppError('The prepared Lakehouse current-snapshot manifest is invalid.', {
      status: 502,
      code: 'invalid_lakehouse_snapshot_manifest',
    });
  }

  const value = manifest as Record<string, unknown>;
  if (
    value.schema_version !== 1 ||
    typeof value.snapshot_id !== 'string' ||
    !/^[A-Za-z0-9._-]{1,128}$/.test(value.snapshot_id) ||
    typeof value.snapshot_at !== 'string' ||
    !isValidUtcTimestamp(value.snapshot_at)
  ) {
    throw new AppError('The prepared Lakehouse current-snapshot manifest has an unsupported shape.', {
      status: 502,
      code: 'invalid_lakehouse_snapshot_manifest',
    });
  }

  return { snapshotId: value.snapshot_id, snapshotAt: value.snapshot_at };
}

function isValidUtcTimestamp(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(value)) {
    return false;
  }
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value.slice(0, 10);
}

function getS3Client(): S3Client {
  if (s3Client) return s3Client;
  const region = getAwsRegion();
  s3Client = new S3Client({
    region,
    credentials: createAssumeRoleCredentialsProvider({
      region,
      roleArn: config.lakehouse.assumeRoleArn,
      sessionName: config.lakehouse.assumeRoleSessionName,
      errorCode: 'lakehouse_assume_role_failed',
    }),
  });
  return s3Client;
}

function getAwsRegion(): string {
  const region = config.lakehouse.region ?? process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION;
  if (!region) {
    throw new AppError('AWS region is not configured for DuckDB Lakehouse reads.', {
      status: 500,
      code: 'lakehouse_aws_region_missing',
    });
  }
  return region;
}

function parquetSource(files: string[], emptySource: string): string {
  if (files.length === 0) return emptySource;
  const paths = files.map(sqlStringLiteral).join(', ');
  return `read_parquet([${paths}], hive_partitioning = true, union_by_name = true)`;
}

function assertSnapshotMatchesManifest(
  rows: Array<Record<string, unknown>>,
  snapshot: PreparedSnapshot,
): void {
  const expected = normalizeSnapshotForComparison(snapshot.snapshotAt);
  for (const row of rows) {
    if (row.snapshot_at === null || row.snapshot_at === undefined) continue;
    if (
      typeof row.snapshot_at !== 'string' ||
      normalizeSnapshotForComparison(row.snapshot_at) !== expected
    ) {
      throw new AppError('The prepared Parquet query returned a different snapshot than its manifest.', {
        status: 409,
        code: 'lakehouse_snapshot_manifest_mismatch',
      });
    }
  }
}

export function assertExpectedSnapshotAt(
  snapshot: PreparedSnapshot,
  expectedSnapshotAt?: string,
): void {
  if (
    expectedSnapshotAt &&
    normalizeSnapshotForComparison(expectedSnapshotAt) !==
      normalizeSnapshotForComparison(snapshot.snapshotAt)
  ) {
    throw new AppError('The prepared Lakehouse snapshot changed while the tool was reading.', {
      status: 409,
      code: 'lakehouse_snapshot_manifest_mismatch',
    });
  }
}

function normalizeSnapshotForComparison(value: string): string {
  const match = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.(\d+))?Z?$/.exec(value);
  if (!match) {
    throw new AppError('Lakehouse returned an invalid snapshot timestamp.', {
      status: 502,
      code: 'invalid_lakehouse_snapshot_timestamp',
    });
  }
  const fraction = match[3]?.replace(/0+$/, '');
  return `${match[1]} ${match[2]}${fraction ? `.${fraction}` : ''}`;
}

function rewriteSources(query: string, sources: Record<PreparedTable, string>): string {
  return query
    .replaceAll('lh_marts.amazon_profitability_exceptions', sources.amazon_profitability_exceptions)
    .replaceAll('lh_marts.amazon_profitability_checks', sources.amazon_profitability_checks)
    .replaceAll('lh_marts.amazon_profitability', sources.amazon_profitability);
}

async function getDuckDBInstance(location: S3Location): Promise<DuckDBInstance> {
  if (!duckDbInstancePromise) {
    duckDbInstancePromise = initializeDuckDB(location);
  }
  try {
    return await duckDbInstancePromise;
  } catch (error) {
    duckDbInstancePromise = undefined;
    throw error;
  }
}

async function initializeDuckDB(location: S3Location): Promise<DuckDBInstance> {
  const instanceOptions: Record<string, string> = {
    threads: String(config.lakehouse.duckdbThreads),
    memory_limit: config.lakehouse.duckdbMemoryLimit,
  };
  if (config.lakehouse.duckdbExtensionDirectory) {
    instanceOptions.extension_directory = config.lakehouse.duckdbExtensionDirectory;
  }
  const instance = await DuckDBInstance.create(':memory:', instanceOptions);
  const connection = await instance.connect();
  let initialized = false;
  try {
    if (!config.lakehouse.duckdbExtensionDirectory) {
      await runAndClose(connection, 'INSTALL httpfs');
      await runAndClose(connection, 'INSTALL aws');
    }
    await runAndClose(connection, 'LOAD httpfs');
    await runAndClose(connection, 'LOAD aws');
    await runAndClose(connection, buildS3SecretSql(location));
    initialized = true;
    return instance;
  } finally {
    connection.disconnectSync();
    if (!initialized) instance.closeSync();
  }
}

function buildS3SecretSql(location: S3Location): string {
  const roleOptions = config.lakehouse.assumeRoleArn
    ? `, CHAIN 'sts', ASSUME_ROLE_ARN ${sqlStringLiteral(config.lakehouse.assumeRoleArn)}`
    : '';
  return `CREATE OR REPLACE SECRET lakehouse_prepared_parquet (
    TYPE s3,
    PROVIDER credential_chain${roleOptions}, REFRESH auto,
    REGION ${sqlStringLiteral(getAwsRegion())},
    SCOPE ${sqlStringLiteral(`${location.root}/`)}
  )`;
}

async function runAndClose(
  connection: Awaited<ReturnType<DuckDBInstance['connect']>>,
  sql: string,
): Promise<void> {
  const result = await connection.run(sql);
  result.closeSync();
}

function sqlStringLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function queryTimeoutError(maxWaitMs: number): AppError {
  return new AppError('DuckDB Lakehouse query timed out.', {
    status: 504,
    code: 'lakehouse_query_timeout',
    details: { waitedMs: maxWaitMs },
  });
}
