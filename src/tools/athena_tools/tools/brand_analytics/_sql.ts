/** Athena (Trino) literal rendering shared by the Brand Analytics report and state helpers. */

export type AthenaColumnType = 'varchar' | 'bigint' | 'double' | 'boolean' | 'date' | 'timestamp' | 'array(varchar)';

export function athenaString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

// Athena's ARRAY[...] constructor takes at most 254 elements.
const ARRAY_CHUNK = 250;

/** A typed Athena literal for one value; null renders as a typed NULL. */
export function athenaLiteral(value: unknown, type: AthenaColumnType): string {
  if (value === null || value === undefined) return `CAST(NULL AS ${type === 'timestamp' ? 'timestamp(6)' : type})`;
  switch (type) {
    case 'array(varchar)': {
      const items = (Array.isArray(value) ? value : []).map((item) => athenaString(String(item)));
      if (items.length === 0) return 'CAST(ARRAY[] AS ARRAY(varchar))';
      const parts: string[] = [];
      for (let i = 0; i < items.length; i += ARRAY_CHUNK) {
        parts.push(`CAST(ARRAY[${items.slice(i, i + ARRAY_CHUNK).join(', ')}] AS ARRAY(varchar))`);
      }
      return parts.length === 1 ? parts[0] : `concat(${parts.join(', ')})`;
    }
    case 'bigint': {
      const n = Number(value);
      if (!Number.isFinite(n)) throw new Error(`Not a number for bigint column: ${String(value)}`);
      return `CAST(${Math.trunc(n)} AS bigint)`;
    }
    case 'double': {
      const n = Number(value);
      if (!Number.isFinite(n)) throw new Error(`Not a number for double column: ${String(value)}`);
      return `CAST(${n} AS double)`;
    }
    case 'boolean':
      return value === true || value === 1 || value === '1' || value === 'true' ? 'TRUE' : 'FALSE';
    case 'date': {
      const text = String(value).slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) throw new Error(`Not a date (YYYY-MM-DD): ${String(value)}`);
      return `DATE '${text}'`;
    }
    case 'timestamp': {
      // Accepts ISO-8601 UTC ('2026-12-16T10:00:00.123Z') and the 'YYYY-MM-DD hh:mm:ss[.ffffff]' form
      // Athena and ClickHouse return.
      const text = String(value).trim().replace('T', ' ').replace(/Z$/, '');
      if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?$/.test(text)) {
        throw new Error(`Not a timestamp: ${String(value)}`);
      }
      return `CAST(TIMESTAMP '${text}' AS timestamp(6))`;
    }
    default:
      return athenaString(String(value));
  }
}

