import initSqlJs from 'sql.js';
import wasm from 'sql.js/dist/sql-wasm-browser.wasm?url';
import { createDemo, type Query } from './query';
import type { DatabaseSchema } from '@mistriwork/engine/shared/schema.js';

async function start() {
  const [sqlite, response] = await Promise.all([
    initSqlJs({ locateFile: () => wasm }),
    fetch('/demo.json'),
  ]);
  if (!response.ok) throw new Error('Could not download the sample database.');
  const { schema, bytes }: { schema: DatabaseSchema; bytes: string } = await response.json();
  const execute = createDemo(sqlite, schema, Uint8Array.from(atob(bytes), c => c.charCodeAt(0)));
  self.onmessage = ({ data }: MessageEvent<Query>) => {
    try {
      self.postMessage({ result: execute(data) });
    } catch (error) {
      self.postMessage({ error: (error as Error).message });
    }
  };
  self.postMessage({ tables: schema.tables.map(table => table.name) });
}

start().catch(() => self.postMessage({ failed: true }));
