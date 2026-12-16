import { runAthenaQuery } from '../../../../clients/athena';
import { config } from '../../../../config';
import { logger } from '../../../../logging/logger';
import { runLakehouseQuery } from '../supply_chain/lakehouse';
import { athenaLiteral, type AthenaColumnType } from './_sql';

/**
 * Brand Analytics MCP state: the configuration and audit rows the brand_analytics_write_* /
 * upload / clustering tools own (RYG overrides, competitors, tracked terms, watchlists, Seller
 * Central uploads, intents, term-to-intent mappings, clustering audit).
 *
 * Storage: Iceberg tables in the Glue database config.athena.brandAnalyticsStateDatabase
 * (default brand_analytics_iceberg), written and read through Athena. DDL lives in
 * athena_ddl/brand_analytics_state/ and must match BA_STATE_TABLES below (a test checks it).
 *
 * Semantics are the ones the ClickHouse SharedReplacingMergeTree(version) tables had:
 *   - append-only: every logical write (upsert, deactivate, reset, last_run_at bump) INSERTs a
 *     new row carrying a newer `version`; nothing is UPDATEd or DELETEd;
 *   - the current row of a business key is the one with the highest `version` (latestStateSql);
 *   - `is_active = false` is a tombstone. It is applied AFTER picking the latest version, so a
 *     deactivated key never falls back to an older active version.
 */

export type StateKeyPart = { column: string; transform?: 'lower' | 'null_as_zero' };

export type StateTableSpec = {
  columns: ReadonlyArray<readonly [string, AthenaColumnType]>;
  /** Business key, in the order of the former ClickHouse ORDER BY. */
  key: readonly StateKeyPart[];
};

const ACTIVE_VERSION: ReadonlyArray<readonly [string, AthenaColumnType]> = [
  ['is_active', 'boolean'],
  ['version', 'timestamp'],
];

export const BA_STATE_TABLES = {
  ba_ryg_thresholds: {
    columns: [
      ['company_id', 'bigint'],
      ['user_id', 'varchar'],
      ['tool', 'varchar'],
      ['signal_group', 'varchar'],
      ['metric', 'varchar'],
      ['color', 'varchar'],
      ['threshold_value', 'double'],
      ['signal_code', 'varchar'],
      ['signal_description', 'varchar'],
      ['is_active', 'boolean'],
      ['version', 'timestamp'],
      ['updated_at', 'timestamp'],
    ],
    // company_id NULL marks a system default (ClickHouse keyed it as ifNull(company_id, 0)).
    key: [
      { column: 'company_id', transform: 'null_as_zero' },
      { column: 'tool' },
      { column: 'signal_group' },
      { column: 'metric' },
      { column: 'color' },
    ],
  },
  ba_competitor_asins: {
    columns: [
      ['company_id', 'bigint'],
      ['marketplace_id', 'varchar'],
      ['competitor_asin', 'varchar'],
      ['competitor_brand', 'varchar'],
      ['competitor_label', 'varchar'],
      ['against_my_asin', 'varchar'],
      ['against_my_product_family', 'varchar'],
      ['priority', 'bigint'],
      ['added_by', 'varchar'],
      ['added_at', 'timestamp'],
      ...ACTIVE_VERSION,
    ],
    key: [
      { column: 'company_id' },
      { column: 'marketplace_id' },
      { column: 'competitor_asin' },
      { column: 'against_my_asin' },
      { column: 'against_my_product_family' },
    ],
  },
  ba_tracked_search_terms: {
    columns: [
      ['company_id', 'bigint'],
      ['marketplace_id', 'varchar'],
      ['asin', 'varchar'],
      ['parent_asin', 'varchar'],
      ['product_family', 'varchar'],
      ['keyword', 'varchar'],
      ['priority', 'bigint'],
      ['intent', 'varchar'],
      ['added_by', 'varchar'],
      ['added_at', 'timestamp'],
      ['is_active', 'boolean'],
      ['notes', 'varchar'],
      ['version', 'timestamp'],
    ],
    key: [
      { column: 'company_id' },
      { column: 'marketplace_id' },
      { column: 'keyword' },
      { column: 'asin' },
      { column: 'parent_asin' },
      { column: 'product_family' },
    ],
  },
  ba_analytics_watchlist: {
    columns: [
      ['company_id', 'bigint'],
      ['marketplace_id', 'varchar'],
      ['watchlist_name', 'varchar'],
      ['grain', 'varchar'],
      ['entity_ids', 'array(varchar)'],
      ['cadence', 'varchar'],
      ['focus', 'varchar'],
      ['owner', 'varchar'],
      ['last_run_at', 'timestamp'],
      ['is_active', 'boolean'],
      ['created_at', 'timestamp'],
      ['updated_at', 'timestamp'],
      ['created_by', 'varchar'],
      ['updated_by', 'varchar'],
      ['notes', 'varchar'],
      ['version', 'timestamp'],
    ],
    key: [{ column: 'company_id' }, { column: 'marketplace_id' }, { column: 'watchlist_name', transform: 'lower' }],
  },
  ba_sqp_query_details_uploads: {
    columns: [
      ['company_id', 'bigint'],
      ['marketplace_id', 'varchar'],
      ['keyword', 'varchar'],
      ['period_start', 'date'],
      ['period_end', 'date'],
      ['total_impressions', 'bigint'],
      ['total_clicks', 'bigint'],
      ['total_click_rate', 'double'],
      ['competitors_json', 'varchar'],
      ['uploaded_by', 'varchar'],
      ['uploaded_at', 'timestamp'],
      ['source_screenshot_s3_uri', 'varchar'],
      ['raw_extracted_json', 'varchar'],
      ...ACTIVE_VERSION,
    ],
    key: [
      { column: 'company_id' },
      { column: 'marketplace_id' },
      { column: 'keyword', transform: 'lower' },
      { column: 'period_start' },
    ],
  },
  ba_user_intents: {
    columns: [
      ['id', 'bigint'],
      ['company_id', 'bigint'],
      ['intent_id', 'varchar'],
      ['intent_name', 'varchar'],
      ['customer_need', 'varchar'],
      ['status', 'varchar'],
      ['search_term_count', 'bigint'],
      ['source', 'varchar'],
      ['clustering_run_id', 'bigint'],
      ['created_at', 'timestamp'],
      ['created_by', 'varchar'],
      ...ACTIVE_VERSION,
    ],
    key: [{ column: 'company_id' }, { column: 'intent_id' }],
  },
  ba_search_term_to_intent: {
    columns: [
      ['id', 'bigint'],
      ['company_id', 'bigint'],
      ['search_term', 'varchar'],
      ['intent_id', 'varchar'],
      ['confidence', 'double'],
      ['contribution_pct', 'double'],
      ['source', 'varchar'],
      ['created_at', 'timestamp'],
      ['created_by', 'varchar'],
      ...ACTIVE_VERSION,
    ],
    key: [{ column: 'company_id' }, { column: 'search_term', transform: 'lower' }, { column: 'intent_id' }],
  },
  ba_intent_cluster_audit: {
    columns: [
      ['id', 'bigint'],
      ['company_id', 'bigint'],
      ['operation_type', 'varchar'],
      ['status', 'varchar'],
      ['input_search_terms_count', 'bigint'],
      ['output_intents_count', 'bigint'],
      ['output_mapping', 'varchar'],
      ['llm_model', 'varchar'],
      ['llm_input_tokens', 'bigint'],
      ['llm_output_tokens', 'bigint'],
      ['created_at', 'timestamp'],
      ['created_by', 'varchar'],
      ...ACTIVE_VERSION,
    ],
    key: [{ column: 'company_id' }, { column: 'id' }],
  },
} as const satisfies Record<string, StateTableSpec>;

export type BaStateTable = keyof typeof BA_STATE_TABLES;

export function baStateDatabase(): string {
  const db = config.athena.brandAnalyticsStateDatabase;
  if (!/^[a-z_][a-z0-9_]*$/.test(db)) throw new Error(`Invalid Brand Analytics state database name: ${db}`);
  return db;
}

/** Fully qualified Iceberg table name, e.g. brand_analytics_iceberg.ba_competitor_asins. */
export function baStateTableRef(table: BaStateTable): string {
  return `${baStateDatabase()}.${table}`;
}

export function stateColumns(table: BaStateTable): string[] {
  return BA_STATE_TABLES[table].columns.map(([name]) => name);
}

function keyPartSql(part: StateKeyPart): string {
  if (part.transform === 'lower') return `lower(${part.column})`;
  if (part.transform === 'null_as_zero') return `coalesce(${part.column}, 0)`;
  return part.column;
}

/** The PARTITION BY list that identifies one business key. */
export function stateKeySql(table: BaStateTable): string {
  return BA_STATE_TABLES[table].key.map(keyPartSql).join(', ');
}

/**
 * Parenthesised subquery returning the latest version of every business key in a state table,
 * with all table columns (the replacement for ClickHouse `FINAL`). Give it an alias at the use
 * site: `FROM ${latestStateSql('ba_user_intents', { where: 'company_id = 106' })} AS li`.
 *
 * `where` is applied BEFORE picking the latest version, so it may only constrain key columns
 * (company_id, marketplace_id, ...): a predicate on a non-key column could select an older
 * version of a key whose newest version no longer matches.
 *
 * `activeOnly` (the default) drops keys whose latest version is a tombstone, which is what the
 * ClickHouse etl.ba_*_current views returned.
 */
export function latestStateSql(
  table: BaStateTable,
  options: { where?: string; activeOnly?: boolean } = {},
): string {
  const columns = stateColumns(table).join(', ');
  const where = options.where ? `\n    WHERE (${options.where})` : '';
  const active = options.activeOnly === false ? '' : ' AND is_active';
  return (
    `(\n` +
    `  SELECT ${columns}\n` +
    `  FROM (\n` +
    `    SELECT ${columns},\n` +
    `      row_number() OVER (PARTITION BY ${stateKeySql(table)} ORDER BY version DESC) AS state_rn\n` +
    `    FROM ${baStateTableRef(table)}${where}\n` +
    `  ) AS versions\n` +
    `  WHERE state_rn = 1${active}\n` +
    `)`
  );
}

/**
 * Output formatting for state timestamps. ClickHouse returned DateTime64(3) as
 * 'YYYY-MM-DD hh:mm:ss.fff'; Athena would return six fractional digits, so the tools format to
 * the shape they have always published.
 */
export function stateTimestampOut(expr: string): string {
  return `format_datetime(${expr}, 'yyyy-MM-dd HH:mm:ss.SSS')`;
}

/** ClickHouse returned is_active (UInt8) as 0/1; keep publishing it that way. */
export function stateFlagOut(expr: string): string {
  return `CAST(${expr} AS integer)`;
}

/**
 * Request-scoped version stamp. Every row written by one tool call carries the same version, so a
 * partially applied multi-table write is identifiable after the fact.
 */
export function nowVersion(): string {
  return new Date().toISOString();
}

// Athena caps a query string at 262,144 bytes; stay well clear of it.
const MAX_STATEMENT_BYTES = 200_000;

function keyOf(table: BaStateTable, row: Record<string, unknown>): string {
  return JSON.stringify(
    BA_STATE_TABLES[table].key.map((part: StateKeyPart) => {
      const value = row[part.column];
      if (part.transform === 'lower') return String(value ?? '').toLowerCase();
      if (part.transform === 'null_as_zero') return value == null ? 0 : Number(value);
      return value ?? null;
    }),
  );
}

/**
 * Render the INSERT statement(s) that append `rows` to a state table. Every column of the table
 * must be present on every row (null is allowed, undefined is not), so a forgotten column fails
 * here rather than silently writing NULL. Rows sharing a business key within one call collapse to
 * the last one: they would carry the same version, and the reader could not order them.
 */
export function renderStateInsertSql(table: BaStateTable, rows: Array<Record<string, unknown>>): string[] {
  const spec = BA_STATE_TABLES[table];
  const columns = spec.columns as ReadonlyArray<readonly [string, AthenaColumnType]>;
  const byKey = new Map<string, Record<string, unknown>>();
  for (const row of rows) {
    for (const [name] of columns) {
      if (row[name] === undefined) throw new Error(`${table}: row is missing column ${name}`);
    }
    for (const name of Object.keys(row)) {
      if (!columns.some(([column]) => column === name)) throw new Error(`${table}: unknown column ${name}`);
    }
    byKey.delete(keyOf(table, row));
    byKey.set(keyOf(table, row), row);
  }

  const head = `INSERT INTO ${baStateTableRef(table)} (${columns.map(([name]) => name).join(', ')})\nVALUES\n`;
  const statements: string[] = [];
  let tuples: string[] = [];
  let bytes = Buffer.byteLength(head);
  for (const row of byKey.values()) {
    const tuple = `(${columns.map(([name, type]) => athenaLiteral(row[name], type)).join(', ')})`;
    const size = Buffer.byteLength(tuple) + 3;
    if (Buffer.byteLength(head) + size > MAX_STATEMENT_BYTES) {
      throw new Error(`${table}: a single row exceeds the Athena statement size limit`);
    }
    if (tuples.length > 0 && bytes + size > MAX_STATEMENT_BYTES) {
      statements.push(head + tuples.join(',\n'));
      tuples = [];
      bytes = Buffer.byteLength(head);
    }
    tuples.push(tuple);
    bytes += size;
  }
  if (tuples.length > 0) statements.push(head + tuples.join(',\n'));
  return statements;
}

/** Run one state DML statement (INSERT) on Athena. */
async function executeStateStatement(query: string): Promise<void> {
  const t0 = Date.now();
  await runAthenaQuery({
    query,
    workGroup: config.athena.workgroup,
    outputLocation: config.athena.outputLocation,
    // An Iceberg commit takes seconds and can queue behind other commits on the same table.
    maxWaitMs: 120_000,
    maxRows: 1,
  });
  logger.info({ brandAnalytics: { elapsedMs: Date.now() - t0, engine: 'athena' } }, 'Brand Analytics state write completed');
}

/** Append versioned rows to a state table. */
export async function insertBrandAnalyticsState(table: BaStateTable, rows: Array<Record<string, unknown>>): Promise<void> {
  if (rows.length === 0) return;
  const statements = renderStateInsertSql(table, rows);
  for (const statement of statements) await executeStateStatement(statement);
  logger.info(
    { brandAnalytics: { table, insertedRows: rows.length, statements: statements.length } },
    'Brand Analytics state insert completed',
  );
}

function assertCompanyId(companyId: number): void {
  if (!Number.isSafeInteger(companyId) || companyId <= 0) {
    throw new Error('Brand Analytics state writes require a positive company_id.');
  }
}

/**
 * The two statements that deactivate every currently active row of a company: a count of the rows
 * that will be tombstoned, and an INSERT ... SELECT that re-appends each of them with
 * is_active = false and the new version (copying every other column server-side, so arrays and
 * timestamps round-trip exactly). `extraWhereSql` may only constrain key columns.
 */
export function renderDeactivateCompanyStateSql(options: {
  table: BaStateTable;
  companyId: number;
  version: string;
  extraWhereSql?: string;
}): { countSql: string; insertSql: string } {
  const { table, companyId, version } = options;
  assertCompanyId(companyId);
  const where = `company_id = ${companyId}${options.extraWhereSql ? ` AND (${options.extraWhereSql})` : ''}`;
  const current = latestStateSql(table, { where, activeOnly: true });
  const columns = stateColumns(table);
  const projection = columns
    .map((name) => {
      if (name === 'is_active') return 'FALSE AS is_active';
      if (name === 'version') return `${athenaLiteral(version, 'timestamp')} AS version`;
      return name;
    })
    .join(', ');
  return {
    countSql: `SELECT count(*) AS n FROM ${current} AS cur`,
    insertSql: `INSERT INTO ${baStateTableRef(table)} (${columns.join(', ')})\nSELECT ${projection}\nFROM ${current} AS cur`,
  };
}

/**
 * Deactivate every currently active row of a company in a state table (the reset actions).
 * Returns the number of rows deactivated, counted in Athena rather than assumed.
 */
export async function deactivateCompanyState(options: {
  table: BaStateTable;
  companyId: number;
  version: string;
  extraWhereSql?: string;
}): Promise<number> {
  const { countSql, insertSql } = renderDeactivateCompanyStateSql(options);
  const counted = await runLakehouseQuery(countSql, 1);
  const n = Number(counted.rows[0]?.n ?? 0);
  if (n > 0) await executeStateStatement(insertSql);
  return n;
}

/**
 * Resolve the country codes MCP callers pass ('US', 'uk') or exact marketplace ids to the canonical
 * Amazon marketplace_id the state rows and the SQP/SCP reports key on, from lh_marts.ba_marketplaces.
 *
 * Several country codes have a second, Non-Amazon (MCF) marketplace (US A2ZV50J4W1RKNI, CA, DE, ...);
 * those sort last so a country code resolves to the real Amazon marketplace.
 *
 * Returns a lowercase-token -> marketplace_id map; unmatched tokens are absent.
 */
export function renderResolveMarketplaceIdsSql(tokens: readonly string[]): string | null {
  const wanted = Array.from(new Set(tokens.map((t) => t.trim().toLowerCase()).filter((t) => t.length > 0)));
  if (wanted.length === 0) return null;
  const list = wanted.map((t) => athenaLiteral(t, 'varchar')).join(', ');
  return (
    `SELECT marketplace_id, lower(country_code) AS country_code_lc, lower(marketplace_id) AS marketplace_id_lc\n` +
    `FROM lh_marts.ba_marketplaces\n` +
    `WHERE lower(country_code) IN (${list}) OR lower(marketplace_id) IN (${list})\n` +
    `ORDER BY (marketplace_id = 'A2ZV50J4W1RKNI' OR coalesce(marketplace_name, '') LIKE 'Non-Amazon%'), marketplace_id`
  );
}

export async function resolveMarketplaceIds(tokens: readonly string[]): Promise<Map<string, string>> {
  const resolved = new Map<string, string>();
  const sql = renderResolveMarketplaceIdsSql(tokens);
  if (!sql) return resolved;
  const result = await runLakehouseQuery(sql, 1000);
  for (const row of result.rows) {
    const marketplaceId = String(row.marketplace_id ?? '');
    if (!marketplaceId) continue;
    const countryCodeLc = String(row.country_code_lc ?? '');
    const marketplaceIdLc = String(row.marketplace_id_lc ?? '');
    // First row wins for a country code (real marketplace first); an exact id maps to itself.
    if (countryCodeLc && !resolved.has(countryCodeLc)) resolved.set(countryCodeLc, marketplaceId);
    if (marketplaceIdLc) resolved.set(marketplaceIdLc, marketplaceId);
  }
  return resolved;
}

/** Athena IN-list filter, 'TRUE' when there is nothing to filter on. */
export function athenaInClause(values: readonly string[] | undefined, column: string, caseInsensitive = false): string {
  if (!values || values.length === 0) return 'TRUE';
  if (caseInsensitive) {
    return `lower(${column}) IN (${values.map((v) => athenaLiteral(v.toLowerCase(), 'varchar')).join(', ')})`;
  }
  return `${column} IN (${values.map((v) => athenaLiteral(v, 'varchar')).join(', ')})`;
}

/**
 * Marketplace filter for the list tools: callers pass country codes or marketplace ids, state rows
 * key on the marketplace id, so match either (the country code via a join to lh_marts.ba_marketplaces
 * aliased `countryAlias`).
 */
export function marketplaceTokenFilterSql(
  marketplaces: readonly string[] | undefined,
  marketplaceIdColumn: string,
  countryAlias: string,
): string {
  const tokens = (marketplaces ?? []).map((m) => athenaLiteral(m.toLowerCase(), 'varchar'));
  if (tokens.length === 0) return 'TRUE';
  return (
    `lower(${marketplaceIdColumn}) IN (${tokens.join(', ')}) ` +
    `OR lower(coalesce(${countryAlias}.country_code, '')) IN (${tokens.join(', ')})`
  );
}

/** `company_id IN (...)` over validated ids. */
export function companyIdsInSql(column: string, companyIds: readonly number[]): string {
  const ids = companyIds.filter((n) => Number.isSafeInteger(n) && n > 0);
  if (ids.length === 0) return 'FALSE';
  return `${column} IN (${ids.join(', ')})`;
}

export type RygThresholdColumn = {
  alias: string;
  /** Restrict to one tool; omitted = any of the `tools` scanned. */
  tool?: string;
  signalGroup: string;
  metric: string;
  color: string;
};

/**
 * One-row relation `(SELECT ...) AS <alias>` pivoting the RYG thresholds a query needs into columns.
 * Per (tool, signal_group, metric, color) the company's override wins over the system default
 * (company_id NULL), updated_at breaking ties. A threshold nobody set is NULL, so the consuming
 * comparison is NULL and falls through to its ELSE branch / COALESCE default.
 */
export function rygThresholdPivotSql(options: {
  companyId: number;
  tools: readonly string[];
  columns: readonly RygThresholdColumn[];
  alias: string;
}): string {
  const { companyId, tools, columns, alias } = options;
  assertCompanyId(companyId);
  const ident = /^[a-z_][a-z0-9_]*$/;
  const lit = (value: string) => athenaLiteral(value, 'varchar');
  if (!ident.test(alias)) throw new Error(`Invalid relation alias: ${alias}`);
  const pivot = columns.map((c) => {
    if (!ident.test(c.alias)) throw new Error(`Invalid threshold column alias: ${c.alias}`);
    const toolClause = c.tool ? `tool = ${lit(c.tool)} AND ` : '';
    return (
      `max(threshold_value) FILTER (WHERE ${toolClause}signal_group = ${lit(c.signalGroup)} ` +
      `AND metric = ${lit(c.metric)} AND color = ${lit(c.color)}) AS ${c.alias}`
    );
  });
  const source = latestStateSql('ba_ryg_thresholds', { where: `company_id = ${companyId} OR company_id IS NULL` });
  return (
    `(\n  SELECT\n    ${pivot.join(',\n    ')}\n` +
    `  FROM (\n` +
    `    SELECT tool, signal_group, metric, color, threshold_value,\n` +
    `      row_number() OVER (PARTITION BY tool, signal_group, metric, color\n` +
    `        ORDER BY CASE WHEN company_id IS NOT NULL THEN 0 ELSE 1 END, updated_at DESC) AS rn\n` +
    `    FROM ${source} AS t\n` +
    `    WHERE tool IN (${tools.map(lit).join(', ')})\n` +
    `  ) AS ranked\n` +
    `  WHERE rn = 1\n` +
    `) AS ${alias}`
  );
}
