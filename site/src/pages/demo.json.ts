import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteAdapter } from '@mistriwork/engine/adapters/sqlite.js';
import { makeDemoDatabase, seedDemoDatabase } from '@mistriwork/engine/server/demo.js';

// Prerender the same fixture as tablewalk --demo. Keep the schema and bytes
// together so a cached schema can never refer to a different database.
export async function GET() {
  const dir = mkdtempSync(join(tmpdir(), 'tablewalk-site-'));
  try {
    const file = join(dir, 'demo.sqlite');
    makeDemoDatabase(file);
    seedDemoDatabase(file, { scale: 150 });
    const adapter = new SqliteAdapter(file);
    const schema = await adapter.introspect().finally(() => adapter.close());
    return Response.json({
      schema: { ...schema, label: 'demo.sqlite' },
      bytes: readFileSync(file).toString('base64'),
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
