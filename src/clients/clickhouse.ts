import { Pool } from 'undici';
import { config } from '../config';
import { AppError } from '../lib/errors';
import { logger } from '../logging/logger';

export type ClickHouseQueryOptions = {
  query: string;
  timeoutMs?: number;
  /**
   * Per-request ClickHouse settings, sent as URL parameters. Use this for settings the parser
   * needs BEFORE it reads the query (e.g. max_query_size); an in-query SETTINGS clause is
   * applied too late for those.
   */
  settings?: Record<string, string | number>;
};

export type ClickHouseQueryResult = {
  query: string;
  columns: Array<{ name: string; type?: string }>;
  rows: Array<Record<string, unknown>>;
  stats?: {
    elapsedSec?: number;
    rowsRead?: number;
    bytesRead?: number;
  };
};

export type ClickHouseInsertOptions = {
  table: string;
  columns: string[];
  rows: Array<Record<string, unknown>>;
  timeoutMs?: number;
};

type ClickHouseJsonPayload = {
  meta?: Array<{ name: string; type?: string }>;
  data?: Array<Record<string, unknown>>;
  statistics?: { elapsed?: number; rows_read?: number; bytes_read?: number };
};

// A dedicated keep-alive connection pool for the ClickHouse origin. Reusing warm
// connections is the whole point: it skips per-call DNS + TCP + TLS, which is what
// blows up under concurrency (Node's DNS lookups share the small libuv threadpool,
// so a concurrent tool's SDK calls can starve a fresh ClickHouse connection). With
// a warm pooled connection there is no per-call lookup to queue.
let pool: Pool | undefined;
let poolOrigin: string | undefined;

function getPool(origin: string): Pool {
  if (pool && poolOrigin === origin) return pool;
  pool?.close().catch(() => {});
  pool = new Pool(origin, {
    connections: 8,
    keepAliveTimeout: 60_000, // keep idle sockets 60s so back-to-back tool calls reuse them
    keepAliveMaxTimeout: 600_000,
  });
  poolOrigin = origin;
  return pool;
}

export async function runClickHouseQuery(
  options: ClickHouseQueryOptions,
): Promise<ClickHouseQueryResult> {
  const { url, user, password } = config.clickhouse;
  if (!url || !password) {
    throw new AppError('ClickHouse is not configured (CLICKHOUSE_URL / CLICKHOUSE_PASSWORD).', {
      status: 500,
      code: 'clickhouse_not_configured',
    });
  }

  const endpoint = new URL(url);
  endpoint.searchParams.set('default_format', 'JSON');
  // Emit UInt64/Int64 as JSON numbers (COUNT(*) etc); our values stay well below 2^53.
  endpoint.searchParams.set('output_format_json_quote_64bit_integers', '0');
  for (const [name, value] of Object.entries(options.settings ?? {})) {
    endpoint.searchParams.set(name, String(value));
  }

  const timeoutMs = options.timeoutMs ?? 60_000;
  const t0 = Date.now();

  let statusCode: number;
  let bodyText: string;
  let headersMs = 0;
  try {
    const res = await getPool(endpoint.origin).request({
      path: `${endpoint.pathname}${endpoint.search}`,
      method: 'POST',
      headers: {
        'X-ClickHouse-User': user,
        'X-ClickHouse-Key': password,
      },
      body: options.query,
      headersTimeout: timeoutMs,
      bodyTimeout: timeoutMs,
    });
    statusCode = res.statusCode;
    // Time-to-headers (connection reuse or DNS+TCP+TLS, + query exec + TTFB).
    headersMs = Date.now() - t0;
    bodyText = await res.body.text();
  } catch (error) {
    throw new AppError('ClickHouse request failed (network/timeout).', {
      status: 504,
      code: 'clickhouse_unreachable',
      details: { message: error instanceof Error ? error.message : String(error) },
    });
  }

  if (statusCode < 200 || statusCode >= 300) {
    // Put ClickHouse's own error in the message: tool callers only ever see the
    // message, so a bare "HTTP 500" left them (and us) unable to tell a memory
    // limit from a syntax error from a missing table.
    const reason = summarizeClickHouseError(bodyText);
    throw new AppError(`ClickHouse query failed (HTTP ${statusCode})${reason ? `: ${reason}` : '.'}`, {
      status: 502,
      code: 'clickhouse_query_failed',
      details: { body: bodyText.slice(0, 1000) },
    });
  }

  const payload = JSON.parse(bodyText) as ClickHouseJsonPayload;
  const totalMs = Date.now() - t0;
  const serverElapsedSec = payload.statistics?.elapsed;

  // If headersMs >> serverElapsedMs, the time is in connection/network/event-loop
  // scheduling (e.g. DNS on a saturated libuv threadpool under concurrency), NOT the query.
  logger.info(
    {
      clickhouse: {
        headersMs,
        bodyMs: totalMs - headersMs,
        totalMs,
        serverElapsedMs: serverElapsedSec !== undefined ? Math.round(serverElapsedSec * 1000) : undefined,
        rows: payload.data?.length ?? 0,
      },
    },
    'ClickHouse query timing',
  );

  return {
    query: options.query,
    columns: (payload.meta ?? []).map((col) => ({ name: col.name, type: col.type })),
    rows: payload.data ?? [],
    stats: payload.statistics
      ? {
          elapsedSec: payload.statistics.elapsed,
          rowsRead: payload.statistics.rows_read,
          bytesRead: payload.statistics.bytes_read,
        }
      : undefined,
  };
}

export async function insertClickHouseJsonEachRow(
  options: ClickHouseInsertOptions,
): Promise<void> {
  const { url, user, password } = config.clickhouse;
  if (!url || !password) {
    throw new AppError('ClickHouse is not configured (CLICKHOUSE_URL / CLICKHOUSE_PASSWORD).', {
      status: 500,
      code: 'clickhouse_not_configured',
    });
  }
  if (!/^[A-Za-z_][A-Za-z0-9_.]*$/.test(options.table)) {
    throw new AppError('Invalid ClickHouse insert table.', {
      status: 500,
      code: 'clickhouse_invalid_insert_target',
    });
  }
  if (options.columns.length === 0 || options.columns.some((column) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(column))) {
    throw new AppError('Invalid ClickHouse insert columns.', {
      status: 500,
      code: 'clickhouse_invalid_insert_target',
    });
  }
  if (options.rows.length === 0) return;

  const endpoint = new URL(url);
  endpoint.searchParams.set(
    'query',
    `INSERT INTO ${options.table} (${options.columns.join(', ')}) FORMAT JSONEachRow`,
  );
  endpoint.searchParams.set('date_time_input_format', 'best_effort');

  const body = `${options.rows.map((row) => JSON.stringify(row)).join('\n')}\n`;
  const timeoutMs = options.timeoutMs ?? 60_000;
  try {
    const response = await getPool(endpoint.origin).request({
      path: `${endpoint.pathname}${endpoint.search}`,
      method: 'POST',
      headers: {
        'X-ClickHouse-User': user,
        'X-ClickHouse-Key': password,
      },
      body,
      headersTimeout: timeoutMs,
      bodyTimeout: timeoutMs,
    });
    const responseBody = await response.body.text();
    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw new AppError(`ClickHouse insert failed (HTTP ${response.statusCode}).`, {
        status: 502,
        code: 'clickhouse_insert_failed',
        details: { body: responseBody.slice(0, 1000) },
      });
    }
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError('ClickHouse insert failed (network/timeout).', {
      status: 504,
      code: 'clickhouse_unreachable',
      details: { message: error instanceof Error ? error.message : String(error) },
    });
  }
}

/**
 * Reduce a ClickHouse HTTP error body to one readable line, e.g.
 * "Code: 241. DB::Exception: Memory limit (total) exceeded ... (MEMORY_LIMIT_EXCEEDED)".
 * The body's trailing "(version x.y)" and stack-trace lines are dropped, and the
 * result is capped so a long echoed query cannot flood the tool response.
 */
export function summarizeClickHouseError(body: string, maxLength = 600): string {
  const firstLine = body
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return '';
  const cleaned = firstLine.replace(/\s*\(version [^)]*\)\s*$/, '').trim();
  return cleaned.length > maxLength ? `${cleaned.slice(0, maxLength)}…` : cleaned;
}
