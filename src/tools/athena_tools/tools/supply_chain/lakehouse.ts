import { runAthenaQuery } from '../../../../clients/athena';
import { config } from '../../../../config';

/**
 * Inventory Planning reporting tables in the lakehouse (Glue database lh_marts, rebuilt hourly by
 * the lakehouse MERGE service from merge/cdc_merge/marts_sql/). They replace the ClickHouse etl.*
 * views of the same names; inventory_planning_core is the snapshot (ClickHouse
 * etl.inventory_planning_snapshot was a view over etl.inventory_planning_core).
 */
export const LAKEHOUSE_MARTS_DATABASE = 'lh_marts';

const NUMERIC_TYPE = /^(tinyint|smallint|integer|int|bigint|double|float|real|decimal)/i;

function typed(value: string | null, type: string): unknown {
  if (value === null) return null;
  if (NUMERIC_TYPE.test(type)) {
    const n = Number(value);
    return Number.isFinite(n) ? n : value;
  }
  if (/^boolean/i.test(type)) return value === 'true';
  if (/^json/i.test(type)) {
    try {
      return JSON.parse(value);
    } catch {
      return value;
    }
  }
  return value;
}

/** Athena returns every value as a string; type them back so rows keep the shape ClickHouse returned. */
export async function runLakehouseQuery(query: string, maxRows?: number): Promise<{ rows: Array<Record<string, unknown>> }> {
  const result = await runAthenaQuery({
    query,
    database: LAKEHOUSE_MARTS_DATABASE,
    workGroup: config.athena.workgroup,
    outputLocation: config.athena.outputLocation,
    maxRows,
  });
  const types = new Map(result.columns.map((c) => [c.name, c.type ?? '']));
  return {
    rows: (result.rows ?? []).map((row) =>
      Object.fromEntries(Object.entries(row).map(([key, value]) => [key, typed(value, types.get(key) ?? '')])),
    ),
  };
}

/** Athena string rows as they are (the inspect tool's contract is string-or-null values). */
export async function runLakehouseStringQuery(query: string, maxRows?: number): Promise<Array<Record<string, string | null>>> {
  const result = await runAthenaQuery({
    query,
    database: LAKEHOUSE_MARTS_DATABASE,
    workGroup: config.athena.workgroup,
    outputLocation: config.athena.outputLocation,
    maxRows,
  });
  return result.rows ?? [];
}

function sqlString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** Athena/Trino string literal: quotes doubled (a backslash is not an escape character in Trino). */
export function athenaStringLiteral(value: string): string {
  return sqlString(value);
}

// Athena's ARRAY[...] constructor takes at most 254 elements, so longer lists are built in chunks.
const ARRAY_CHUNK = 250;

function chunkedArray(items: string[], emptyType: string, cast?: string): string {
  if (items.length === 0) return `CAST(ARRAY[] AS ARRAY(${emptyType}))`;
  const parts: string[] = [];
  for (let i = 0; i < items.length; i += ARRAY_CHUNK) {
    const part = `ARRAY[${items.slice(i, i + ARRAY_CHUNK).join(',')}]`;
    parts.push(cast ? `CAST(${part} AS ARRAY(${cast}))` : part);
  }
  return parts.length === 1 ? parts[0] : `concat(${parts.join(', ')})`;
}

export function athenaVarcharArray(values: string[]): string {
  return chunkedArray(values.map(sqlString), 'varchar');
}

export function athenaBigintArray(values: number[]): string {
  return chunkedArray(values.map((n) => String(Math.trunc(n))), 'bigint', 'bigint');
}
