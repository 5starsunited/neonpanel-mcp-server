import { runAthenaQuery } from '../../../../clients/athena';
import { config } from '../../../../config';
import { logger } from '../../../../logging/logger';
import { athenaLiteral, type AthenaColumnType } from '../brand_analytics/_sql';
import { runLakehouseQuery } from '../supply_chain/lakehouse';

/**
 * Delivery Monitor storage: Iceberg tables in the Glue database config.athena.deliveryMonitorDatabase
 * (default delivery_monitor_iceberg), read and written through Athena. Contract:
 * athena_ddl/delivery_monitor_state/schema.json (a test checks DM_TABLES against it).
 *
 * Semantics (those of the former ReplacingMergeTree(version) tables):
 *   - append-only: every write INSERTs rows carrying a newer version column; nothing is UPDATEd;
 *   - the current row of a business key is the one with the highest version: the `<table>_current`
 *     views (with is_active = 1 where DM_TABLES[table].currentFilter says so), or latestSql() when
 *     a reader needs the latest version without that filter (inactive rows included);
 *   - 0/1 flags are bigint, timestamps are UTC `timestamp`, dates `date`.
 */

export type DmColumnType = AthenaColumnType | 'array(bigint)';

export type DmTableSpec = {
  columns: ReadonlyArray<readonly [string, DmColumnType]>;
  key: readonly string[];
  version: string;
  /** What the `<table>_current` view filters on after picking the latest version. */
  currentFilter: 'is_active = 1' | null;
};

const AUDIT: ReadonlyArray<readonly [string, DmColumnType]> = [
  ['updated_at', 'timestamp'],
  ['updated_by', 'varchar'],
  ['reason', 'varchar'],
  ['version', 'timestamp'],
];

export const DM_TABLES = {
  dm_tracked_asins: {
    columns: [
      ['company_id', 'bigint'],
      ['marketplace_id', 'varchar'],
      ['asin', 'varchar'],
      ['parent_asin', 'varchar'],
      ['product_family', 'varchar'],
      ['brand', 'varchar'],
      ['priority', 'bigint'],
      ['expected_seller', 'varchar'],
      ['region_codes', 'array(varchar)'],
      ['tags', 'array(varchar)'],
      ['notes', 'varchar'],
      ['is_active', 'bigint'],
      ['created_at', 'timestamp'],
      ...AUDIT,
    ],
    key: ['company_id', 'marketplace_id', 'asin'],
    version: 'version',
    currentFilter: 'is_active = 1',
  },
  dm_regions: {
    columns: [
      ['company_id', 'bigint'],
      ['region_code', 'varchar'],
      ['marketplace_id', 'varchar'],
      ['zip', 'varchar'],
      ['location_code', 'bigint'],
      ['location_coordinate', 'varchar'],
      ['language_code', 'varchar'],
      ['timezone', 'varchar'],
      ['capture_time', 'varchar'],
      ['is_active', 'bigint'],
      ['speed', 'varchar'],
      ...AUDIT,
    ],
    key: ['company_id', 'region_code'],
    version: 'version',
    currentFilter: null,
  },
  dm_thresholds: {
    columns: [
      ['company_id', 'bigint'],
      ['threshold_key', 'varchar'],
      ['signal', 'varchar'],
      ['value', 'double'],
      ['is_active', 'bigint'],
      ...AUDIT,
    ],
    key: ['company_id', 'threshold_key'],
    version: 'version',
    currentFilter: 'is_active = 1',
  },
  dm_company_settings: {
    columns: [
      ['company_id', 'bigint'],
      ['max_tracked_asins', 'bigint'],
      ['is_active', 'bigint'],
      ...AUDIT,
    ],
    key: ['company_id'],
    version: 'version',
    currentFilter: 'is_active = 1',
  },
  dm_snapshots_raw: {
    columns: [
      ['task_id', 'varchar'],
      ['run_id', 'varchar'],
      ['is_adhoc', 'bigint'],
      ['requested_by_company_id', 'bigint'],
      ['marketplace_id', 'varchar'],
      ['asin', 'varchar'],
      ['location_code', 'bigint'],
      ['zip', 'varchar'],
      ['capture_date', 'date'],
      ['attempt', 'bigint'],
      ['status', 'varchar'],
      ['status_code', 'bigint'],
      ['status_message', 'varchar'],
      ['posted_at', 'timestamp'],
      ['completed_at', 'timestamp'],
      ['captured_at', 'timestamp'],
      ['cost_usd', 'double'],
      ['speed', 'varchar'],
      ['check_url', 'varchar'],
      ['response_json', 'varchar'],
      ['version', 'timestamp'],
    ],
    key: ['capture_date', 'location_code', 'asin', 'task_id'],
    version: 'version',
    currentFilter: null,
  },
  dm_offers: {
    columns: [
      ['task_id', 'varchar'],
      ['marketplace_id', 'varchar'],
      ['asin', 'varchar'],
      ['location_code', 'bigint'],
      ['capture_date', 'date'],
      ['offer_rank', 'bigint'],
      ['is_main_offer', 'bigint'],
      ['seller_name', 'varchar'],
      ['condition', 'varchar'],
      ['price', 'double'],
      ['currency', 'varchar'],
      ['delivery_date', 'date'],
      ['fastest_date_from', 'timestamp'],
      ['fastest_date_to', 'timestamp'],
      ['delivery_message', 'varchar'],
      ['delivery_message_raw', 'varchar'],
      ['fastest_delivery_message_raw', 'varchar'],
      ['delivery_price', 'double'],
      ['is_prime_eligible', 'bigint'],
      ['inserted_at', 'timestamp'],
    ],
    key: ['capture_date', 'location_code', 'asin', 'task_id', 'offer_rank'],
    version: 'inserted_at',
    currentFilter: null,
  },
  dm_daily_signals: {
    columns: [
      ['company_id', 'bigint'],
      ['marketplace_id', 'varchar'],
      ['asin', 'varchar'],
      ['parent_asin', 'varchar'],
      ['product_family', 'varchar'],
      ['brand', 'varchar'],
      ['priority', 'bigint'],
      ['region_code', 'varchar'],
      ['zip', 'varchar'],
      ['capture_date', 'date'],
      ['captured_at', 'timestamp'],
      ['tier', 'varchar'],
      ['tier_rank', 'bigint'],
      ['signal', 'varchar'],
      ['days_to_delivery_fastest', 'bigint'],
      ['days_to_delivery_standard', 'bigint'],
      ['delivery_message', 'varchar'],
      ['delivery_message_raw', 'varchar'],
      ['fastest_delivery_message_raw', 'varchar'],
      ['delivery_price', 'double'],
      ['buybox_seller', 'varchar'],
      ['is_expected_seller', 'bigint'],
      ['buybox_price', 'double'],
      ['offer_count', 'bigint'],
      ['used_offer_count', 'bigint'],
      ['prev_signal', 'varchar'],
      ['prev_tier', 'varchar'],
      ['signal_changed', 'bigint'],
      ['trend', 'varchar'],
      ['days_in_current_signal', 'bigint'],
      ['best_tier_7d', 'varchar'],
      ['worst_tier_7d', 'varchar'],
      ['snapshot_task_id', 'varchar'],
      ['run_id', 'varchar'],
      ['check_url', 'varchar'],
      ['parse_confidence', 'double'],
      ['cost_usd', 'double'],
      ['built_at', 'timestamp'],
      ['version', 'timestamp'],
    ],
    key: ['company_id', 'asin', 'region_code', 'capture_date'],
    version: 'version',
    currentFilter: null,
  },
  dm_runs: {
    columns: [
      ['run_id', 'varchar'],
      ['region_code', 'varchar'],
      ['marketplace_id', 'varchar'],
      ['location_code', 'bigint'],
      ['zip', 'varchar'],
      ['timezone', 'varchar'],
      ['capture_date', 'date'],
      ['scheduled_for', 'timestamp'],
      ['started_at', 'timestamp'],
      ['finished_at', 'timestamp'],
      ['status', 'varchar'],
      ['company_ids', 'array(bigint)'],
      ['tasks_posted', 'bigint'],
      ['tasks_completed', 'bigint'],
      ['tasks_failed', 'bigint'],
      ['tasks_unknown', 'bigint'],
      ['median_latency_sec', 'double'],
      ['cost_usd', 'double'],
      ['notes', 'varchar'],
      ['version', 'timestamp'],
    ],
    key: ['capture_date', 'region_code', 'location_code', 'run_id'],
    version: 'version',
    currentFilter: null,
  },
} as const satisfies Record<string, DmTableSpec>;

export type DmTable = keyof typeof DM_TABLES;

export function dmDatabase(): string {
  const db = config.athena.deliveryMonitorDatabase;
  if (!/^[a-z_][a-z0-9_]*$/.test(db)) throw new Error(`Invalid Delivery Monitor database name: ${db}`);
  return db;
}

/** Base table, e.g. delivery_monitor_iceberg.dm_regions (every version of every row). */
export function dmTable(table: DmTable): string {
  return `${dmDatabase()}.${table}`;
}

/** The `<table>_current` view: latest version per business key, with the table's currentFilter. */
export function dmCurrent(table: DmTable): string {
  return `${dmDatabase()}.${table}_current`;
}

/** The ASIN rollup across regions (one row per company, marketplace, asin, capture_date), over dm_daily_signals_current. */
export function dmRollup(): string {
  return `${dmDatabase()}.dm_asin_daily_rollup`;
}

export function dmColumns(table: DmTable): string[] {
  return DM_TABLES[table].columns.map(([name]) => name);
}

/**
 * Parenthesised subquery with the latest version of every business key and NO is_active filter
 * (inactive rows included). `where` is applied before picking the latest version, so it may only
 * constrain key columns. Alias it at the use site.
 */
export function latestSql(table: DmTable, where?: string): string {
  const spec: DmTableSpec = DM_TABLES[table];
  const columns = dmColumns(table).join(', ');
  return (
    `(\n` +
    `  SELECT ${columns}\n` +
    `  FROM (\n` +
    `    SELECT ${columns},\n` +
    `      row_number() OVER (PARTITION BY ${spec.key.join(', ')} ORDER BY ${spec.version} DESC) AS state_rn\n` +
    `    FROM ${dmTable(table)}${where ? `\n    WHERE ${where}` : ''}\n` +
    `  ) AS versions\n` +
    `  WHERE state_rn = 1\n` +
    `)`
  );
}

/**
 * The tools have always published timestamps as millisecond text ('YYYY-MM-DD hh:mm:ss.fff'); Athena
 * would return six fractional digits, so they are formatted to that shape.
 */
export function tsOut(expr: string): string {
  return `format_datetime(${expr}, 'yyyy-MM-dd HH:mm:ss.SSS')`;
}

/**
 * Normalise a timestamp to UTC 'YYYY-MM-DD hh:mm:ss.fff' for an Athena timestamp literal. Accepts ISO-8601
 * ('2026-12-16T10:00:00.123Z'), the text form the tools read back ('2026-12-16 10:00:00.123') and
 * DataForSEO's '2026-12-16 10:00:00 +00:00' (any offset). No zone = UTC. Unparseable -> null.
 */
export function utcTimestamp(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  const m = String(value)
    .trim()
    .match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)\s*(Z|[+-]\d{2}(?::?\d{2})?)?$/i);
  if (!m) return null;
  let offset = (m[3] ?? 'Z').toUpperCase();
  if (/^[+-]\d{2}$/.test(offset)) offset += ':00';
  else if (/^[+-]\d{4}$/.test(offset)) offset = `${offset.slice(0, 3)}:${offset.slice(3)}`;
  const time = m[2].length === 5 ? `${m[2]}:00` : m[2];
  const [hms, frac = ''] = time.split('.');
  const ms = Date.parse(`${m[1]}T${hms}.${(frac + '000').slice(0, 3)}${offset}`);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString().replace('T', ' ').replace('Z', '');
}

/** Athena literal for one DM column value. Strings lose NUL characters (Athena rejects them in SQL text). */
export function dmLiteral(value: unknown, type: DmColumnType): string {
  if (type === 'array(bigint)') {
    if (value === null || value === undefined) return 'CAST(NULL AS array(bigint))';
    const items = (Array.isArray(value) ? value : []).map((v) => athenaLiteral(v, 'bigint'));
    return items.length === 0 ? 'CAST(ARRAY[] AS ARRAY(bigint))' : `ARRAY[${items.join(', ')}]`;
  }
  if (type === 'timestamp') return athenaLiteral(utcTimestamp(value), 'timestamp');
  if (type === 'varchar' && value !== null && value !== undefined) {
    return athenaLiteral(String(value).replace(/\u0000/g, ''), 'varchar');
  }
  if (type === 'array(varchar)' && Array.isArray(value)) {
    return athenaLiteral(value.map((v) => String(v).replace(/\u0000/g, '')), 'array(varchar)');
  }
  return athenaLiteral(value, type);
}

// Athena caps a query string at 262,144 bytes; stay well clear of it.
export const MAX_STATEMENT_BYTES = 200_000;

/**
 * INSERT statement(s) appending `rows` to a DM table, batched so each stays under MAX_STATEMENT_BYTES.
 * Every column must be present on every row (null is allowed, undefined is not); extra properties on a
 * row are ignored.
 */
export function renderInsertSql(table: DmTable, rows: ReadonlyArray<Record<string, unknown>>): string[] {
  const columns = DM_TABLES[table].columns as ReadonlyArray<readonly [string, DmColumnType]>;
  const head = `INSERT INTO ${dmTable(table)} (${columns.map(([name]) => name).join(', ')})\nVALUES\n`;
  const headBytes = Buffer.byteLength(head);
  const statements: string[] = [];
  let tuples: string[] = [];
  let bytes = headBytes;
  for (const row of rows) {
    for (const [name] of columns) {
      if (row[name] === undefined) throw new Error(`${table}: row is missing column ${name}`);
    }
    const tuple = `(${columns.map(([name, type]) => dmLiteral(row[name], type)).join(', ')})`;
    const size = Buffer.byteLength(tuple) + 2;
    if (headBytes + size > MAX_STATEMENT_BYTES) throw new Error(`${table}: a single row exceeds the Athena statement size limit`);
    if (tuples.length > 0 && bytes + size > MAX_STATEMENT_BYTES) {
      statements.push(head + tuples.join(',\n'));
      tuples = [];
      bytes = headBytes;
    }
    tuples.push(tuple);
    bytes += size;
  }
  if (tuples.length > 0) statements.push(head + tuples.join(',\n'));
  return statements;
}

/** Iceberg commits are optimistic; a concurrent writer (the hourly worker) can make ours fail. */
export function isCommitConflict(error: unknown): boolean {
  const text = error instanceof Error ? `${error.message} ${JSON.stringify((error as any).details ?? {})}` : String(error);
  return /ICEBERG_COMMIT_ERROR|CommitFailedException|concurrent(?:ly)? (?:commit|modif|update)|ConcurrentModification/i.test(text);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Run one DML statement, retrying commit conflicts (a failed commit wrote nothing, so a retry is safe). */
export async function executeWithRetry(
  statement: string,
  run: (sql: string) => Promise<unknown> = runStatement,
  options: { attempts?: number; baseDelayMs?: number } = {},
): Promise<number> {
  const attempts = options.attempts ?? 6;
  const base = options.baseDelayMs ?? 1_000;
  for (let attempt = 1; ; attempt++) {
    try {
      await run(statement);
      return attempt;
    } catch (error) {
      if (attempt >= attempts || !isCommitConflict(error)) throw error;
      const delay = base * 2 ** (attempt - 1) + Math.floor(Math.random() * base);
      logger.warn({ deliveryMonitor: { attempt, delayMs: delay } }, 'Delivery monitor Iceberg commit conflict; retrying');
      await sleep(delay);
    }
  }
}

async function runStatement(statement: string): Promise<void> {
  await runAthenaQuery({
    query: statement,
    workGroup: config.athena.workgroup,
    outputLocation: config.athena.outputLocation,
    // An Iceberg commit takes seconds and can queue behind other commits on the same table.
    maxWaitMs: 120_000,
    maxRows: 1,
  });
}

/** Append rows to a DM table (sequential statements: concurrent commits to one table would conflict). */
export async function insertRows(table: DmTable, rows: ReadonlyArray<Record<string, unknown>>): Promise<void> {
  if (rows.length === 0) return;
  const t0 = Date.now();
  const statements = renderInsertSql(table, rows);
  for (const statement of statements) await executeWithRetry(statement);
  logger.info(
    { deliveryMonitor: { table, insertedRows: rows.length, statements: statements.length, elapsedMs: Date.now() - t0 } },
    'Delivery monitor insert completed',
  );
}

/** Athena SELECT; numbers, booleans and JSON come back typed (runLakehouseQuery). */
export async function selectRows(sql: string): Promise<Array<Record<string, unknown>>> {
  const t0 = Date.now();
  const result = await runLakehouseQuery(sql, 10_000);
  logger.info({ deliveryMonitor: { rows: result.rows.length, elapsedMs: Date.now() - t0 } }, 'Delivery monitor query completed');
  return result.rows;
}
