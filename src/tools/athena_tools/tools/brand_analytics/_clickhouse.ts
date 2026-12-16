/**
 * ClickHouse-dialect string helpers, kept only for the tool groups outside Brand Analytics that
 * still import them (delivery_monitor, supply_chain). Nothing here talks to ClickHouse, and no
 * Brand Analytics tool uses this module: BA runs on Athena (_lakehouse.ts, _state.ts).
 * Move these next to their remaining users and delete this file once those groups migrate.
 */

export function sqlEscapeString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

export function sqlStringLiteral(value: string): string {
  return `'${sqlEscapeString(value)}'`;
}

export function sqlStringArrayExpr(values: string[]): string {
  return `CAST([${values.map(sqlStringLiteral).join(',')}], 'Array(String)')`;
}

export function sqlUInt64ArrayExpr(values: number[]): string {
  if (values.some((value) => !Number.isSafeInteger(value) || value < 0)) {
    throw new Error('ClickHouse UInt64 arrays require non-negative safe integers.');
  }
  return `CAST([${values.map(String).join(',')}], 'Array(UInt64)')`;
}

export function sqlNullableStringExpr(value?: string | null): string {
  return value == null || value.trim().length === 0
    ? 'CAST(NULL AS Nullable(String))'
    : sqlStringLiteral(value);
}

export function sqlNullableDateExpr(value?: string | null): string {
  if (value == null || value.trim().length === 0) {
    return 'CAST(NULL AS Nullable(Date))';
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new Error('ClickHouse dates must use YYYY-MM-DD.');
  }
  return `toDate(${sqlStringLiteral(value)})`;
}

/** Request-scoped version stamp (ISO-8601 UTC) for append-only versioned state rows. */
export function nowVersion(): string {
  return new Date().toISOString();
}
