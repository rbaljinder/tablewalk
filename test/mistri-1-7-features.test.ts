import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Registry } from '@mistriwork/engine/host';
import { clearJournal } from '@mistriwork/engine/server/journal.js';
import { startTelemetry } from '@mistriwork/engine/adapters/telemetry/start.js';
import { log as traceLog } from '@mistriwork/engine/adapters/telemetry/trace.js';
import { runTool, setToolProfile } from '../src/server/mcp.js';
import { inspectPoolHealth, PERF_RULES } from '../src/server/perf.js';

async function withDb(run: (ctx: { registry: Registry; owner: string; db: DatabaseSync }) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'tablewalk-1-7-'));
  const owner = basename(dir);
  const dbPath = join(dir, 'sample.db');
  const db = new DatabaseSync(dbPath);
  const registry = new Registry();
  try {
    db.exec(`
      CREATE TABLE account (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        balance INTEGER NOT NULL DEFAULT 100
      );
      INSERT INTO account (id, name, balance) VALUES (1, 'Acme', 100), (2, 'Globex', 250);
    `);
    registry.add({ id: owner, name: owner, url: dbPath, source: 'config', writable: true });
    await run({ registry, owner, db });
  } finally {
    setToolProfile('full');
    await registry.closeAll();
    db.close();
    clearJournal(owner);
    rmSync(dir, { recursive: true, force: true });
  }
}

test('MCP update supports atomic { add: number } deltas, dryRun, revert, and rejects invalid deltas', async () => {
  await withDb(async ({ registry, owner, db }) => {
    const readBalance = () => (db.prepare('SELECT balance FROM account WHERE id = 1').get() as { balance: number }).balance;

    // 1. Dry-run atomic add rolls back without writing
    const dry = await runTool(registry, 'update', {
      connection: owner,
      table: 'account',
      key: { id: 1 },
      set: { balance: { add: 50 } },
      dryRun: true,
    });
    assert.equal(dry.isError, false, JSON.stringify(dry));
    assert.equal(dry.structuredContent?.dryRun, true);
    assert.equal((dry.structuredContent?.applied as Record<string, unknown>)?.balance, 150);
    assert.equal(readBalance(), 100);

    // 2. Real atomic increment commits and returns undoId
    const inc = await runTool(registry, 'update', {
      connection: owner,
      table: 'account',
      key: { id: 1 },
      set: { balance: { add: 75 } },
    });
    assert.equal(inc.isError, false, JSON.stringify(inc));
    assert.equal((inc.structuredContent?.applied as Record<string, unknown>)?.balance, 175);
    assert.equal(typeof inc.structuredContent?.undoId, 'number');
    assert.equal(readBalance(), 175);

    // 3. Atomic decrement
    const dec = await runTool(registry, 'update', {
      connection: owner,
      table: 'account',
      key: { id: 1 },
      set: { balance: { add: -25 } },
    });
    assert.equal(dec.isError, false, JSON.stringify(dec));
    assert.equal((dec.structuredContent?.applied as Record<string, unknown>)?.balance, 150);
    assert.equal(readBalance(), 150);

    // 4. Revert restores prior balance
    const rev = await runTool(registry, 'revert', {
      connection: owner,
      expectedId: dec.structuredContent?.undoId,
      confirm: true,
    });
    assert.equal(rev.isError, false, JSON.stringify(rev));
    assert.equal(readBalance(), 175);

    // 5. Reject malformed delta objects
    for (const bad of [{ add: '50' }, { add: 1, extra: true }, { nope: 1 }]) {
      const res = await runTool(registry, 'update', {
        connection: owner,
        table: 'account',
        key: { id: 1 },
        set: { balance: bad },
      });
      assert.equal(res.isError, true, `expected rejection for ${JSON.stringify(bad)}`);
    }
  });
});

test('inspectPoolHealth and MCP perf surface live pool metrics and pool-saturation findings', async () => {
  const healthy = inspectPoolHealth(
    [
      {
        role: 'read',
        pooler: 'none',
        size: 8,
        open: 4,
        inUse: 2,
        waiting: 0,
        saturated: false,
        checkouts: 40,
        queued: 0,
        timedOut: 0,
        failed: 0,
      },
    ],
    '/c/demo',
  );
  assert.equal(healthy.pool.length, 1);
  assert.equal(healthy.findings.length, 0);

  const saturated = inspectPoolHealth(
    [
      {
        role: 'read',
        replica: 0,
        pooler: 'transaction',
        size: 4,
        open: 4,
        inUse: 4,
        waiting: 3,
        saturated: true,
        checkouts: 120,
        queued: 14,
        timedOut: 2,
        failed: 0,
      },
    ],
    '/c/demo',
  );
  assert.equal(saturated.findings.length, 1);
  assert.equal(saturated.findings[0].rule, 'pool-saturation');
  assert.equal(saturated.findings[0].severity, 'high');
  assert.match(saturated.findings[0].message, /read#0/);
  assert.ok(PERF_RULES['pool-saturation']);

  await withDb(async ({ registry, owner }) => {
    const { adapter } = await registry.open(owner);
    Reflect.set(adapter, 'poolStats', () => [
      {
        role: 'read',
        pooler: 'transaction',
        size: 4,
        open: 4,
        inUse: 4,
        waiting: 1,
        saturated: true,
        checkouts: 88,
        queued: 5,
        timedOut: 0,
        failed: 0,
      },
    ]);
    const perfRes = await runTool(registry, 'perf', { connection: owner, all: true });
    assert.equal(perfRes.isError, false, JSON.stringify(perfRes));
    const pool = perfRes.structuredContent?.pool as Array<{ role: string; saturated: boolean }> | undefined;
    assert.equal(pool?.length, 1);
    assert.equal(pool?.[0].role, 'read');
    assert.equal(pool?.[0].saturated, true);
    const findings = (perfRes.structuredContent?.findings ?? []) as Array<{ rule: string }>;
    assert.ok(findings.some((f) => f.rule === 'pool-saturation'));
  });
});

test('startTelemetry emits structured NDJSON lines when MISTRI_LOG_FORMAT=json is enabled', async () => {
  const telemetry = await startTelemetry({ MISTRI_LOG_FORMAT: 'json', MISTRI_LOG_LEVEL: 'info' }, '1.1.0', () => {}, 'tablewalk');
  const captured: string[] = [];
  const origWrite = process.stdout.write;
  try {
    process.stdout.write = ((chunk: string | Uint8Array) => {
      captured.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    }) as typeof process.stdout.write;
    traceLog('info', 'http', 'request handled', { attributes: { status: 200, path: '/api/query' } });
    traceLog('debug', 'http', 'filtered below info level');
  } finally {
    process.stdout.write = origWrite;
    await telemetry.shutdown();
  }
  const jsonLines = captured
    .join('')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  assert.equal(jsonLines.length, 1, `captured stdout: ${JSON.stringify(captured)}`);
  const parsed = JSON.parse(jsonLines[0]) as Record<string, unknown>;
  assert.equal(parsed.service, 'tablewalk');
  assert.equal(parsed.version, '1.1.0');
  assert.equal(parsed.source, 'http');
  assert.equal(parsed.message, 'request handled');
  assert.equal(parsed.status, 200);
});
