import { mkdir } from 'node:fs/promises';
import { DuckDBInstance } from '@duckdb/node-api';

const extensionDirectory = process.argv[2];
if (!extensionDirectory) {
  throw new Error('Provide the DuckDB extension directory path.');
}

await mkdir(extensionDirectory, { recursive: true });
const instance = await DuckDBInstance.create(':memory:', {
  extension_directory: extensionDirectory,
});
const connection = await instance.connect();
try {
  for (const sql of ['INSTALL httpfs', 'INSTALL aws', 'LOAD httpfs', 'LOAD aws']) {
    const result = await connection.run(sql);
    result.closeSync();
  }
} finally {
  connection.disconnectSync();
  instance.closeSync();
}
