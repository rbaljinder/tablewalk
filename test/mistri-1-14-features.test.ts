import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Registry } from '@mistriwork/engine/host';
import { readXlsxEntries } from '@mistriwork/engine/server/http/xlsxExport.js';
import { clearJournal } from '@mistriwork/engine/server/journal.js';
import { runTool, setToolProfile } from '../src/server/mcp.js';
import { maybeStaticImportTarget } from '../src/server/cli/ephemeralImport.js';
import { DEFAULT_PORTS, buildConnectionUrl, isFileDriver, parseConnectionUrl } from '../src/client/connurl.js';

async function withDb(run: (ctx: { registry: Registry; owner: string; dbPath: string; dir: string }) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'tablewalk-1-14-'));
  const owner = basename(dir);
  const dbPath = join(dir, 'sample.db');
  const db = new DatabaseSync(dbPath);
  const registry = new Registry();
  try {
    db.exec(`
      CREATE TABLE customer (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        email TEXT NOT NULL,
        total REAL NOT NULL
      );
      INSERT INTO customer (id, name, email, total) VALUES
        (1, 'Dry Creek Vineyards', 'billing@drycreek.example', 1247.40),
        (2, 'Harbour Freight', 'ap@harbour.example', 892.00);
    `);
    registry.add({ id: owner, name: owner, url: dbPath, source: 'config' });
    await run({ registry, owner, dbPath, dir });
  } finally {
    setToolProfile('full');
    await registry.closeAll();
    db.close();
    clearJournal(owner);
    rmSync(dir, { recursive: true, force: true });
  }
}

test('MCP export writes valid OOXML .xlsx workbooks, supports redact, and refuses gzip', async () => {
  await withDb(async ({ registry, owner }) => {
    const res = await runTool(registry, 'export', {
      connection: owner,
      query: 'customer',
      format: 'xlsx',
      redact: true,
      name: 'customers-sheet',
    });
    assert.equal(res.isError, false, JSON.stringify(res));
    const sc = res.structuredContent as Record<string, unknown>;
    assert.equal(sc.format, 'xlsx');
    assert.equal(sc.rows, 2);
    assert.equal(sc.redacted, true);
    const outPath = String(sc.path);
    assert.ok(outPath.endsWith('.xlsx'), outPath);
    try {
      const buf = readFileSync(outPath);
      const entries = readXlsxEntries(buf);
      assert.ok(entries['[Content_Types].xml']);
      assert.ok(entries['xl/worksheets/sheet1.xml']);
      const sheetXml = entries['xl/worksheets/sheet1.xml'].toString('utf8');
      assert.ok(!sheetXml.includes('billing@drycreek.example'), 'email should be redacted in xlsx output');
    } finally {
      rmSync(outPath, { force: true });
    }

    const bad = await runTool(registry, 'export', {
      connection: owner,
      query: 'customer',
      format: 'xlsx',
      compress: 'gzip',
    });
    assert.equal(bad.isError, true);
  });
});

test('multi-dialect URL parser and ephemeral import guard handle MySQL, DuckDB, Parquet, MSSQL, and ClickHouse', () => {
  // Multi-dialect URL round-trips & default port stripping
  assert.equal(parseConnectionUrl('mysql://root:pw@db.local:3306/shop').driver, 'mysql');
  assert.equal(parseConnectionUrl('mysql://root:pw@db.local:3306/shop').port, '');
  assert.equal(parseConnectionUrl('mariadb://app@db.local/shop').driver, 'mariadb');
  assert.equal(parseConnectionUrl('mssql://sa:pw@sql.local:1433/erp').driver, 'mssql');
  assert.equal(parseConnectionUrl('sqlserver://sa:pw@sql.local/erp').driver, 'mssql');
  assert.equal(parseConnectionUrl('clickhouse://default@ch.local:8123/analytics').driver, 'clickhouse');
  assert.equal(parseConnectionUrl('clickhouse://default@ch.local:8123/analytics').port, '');
  assert.equal(DEFAULT_PORTS.mysql, 3306);
  assert.equal(DEFAULT_PORTS.mssql, 1433);
  assert.equal(DEFAULT_PORTS.clickhouse, 8123);

  // DuckDB & Parquet file drivers
  assert.equal(isFileDriver('duckdb'), true);
  assert.equal(isFileDriver('sqlite'), true);
  assert.equal(isFileDriver('mysql'), false);
  assert.equal(parseConnectionUrl('duckdb:./metrics.duckdb').driver, 'duckdb');
  assert.equal(parseConnectionUrl('./events.parquet').driver, 'duckdb');
  assert.equal(buildConnectionUrl({ driver: 'duckdb', file: './events.parquet' }), './events.parquet');
  assert.equal(buildConnectionUrl({ driver: 'duckdb', file: './warehouse' }), 'duckdb:./warehouse');

  // Ephemeral SQLite import must NOT intercept multi-dialect URLs or DuckDB/Parquet files/dirs
  for (const target of [
    'mysql://root@localhost/app',
    'mariadb://root@localhost/app',
    'mssql://sa@localhost/app',
    'sqlserver://sa@localhost/app',
    'clickhouse://localhost:8123/default',
    'ch+https://localhost:8443/default',
    'duckdb:./analytics.duckdb',
    './analytics.duckdb',
    './events.parquet',
  ]) {
    assert.equal(maybeStaticImportTarget(target), false, `should not treat ${target} as ephemeral import`);
  }

  const tmp = mkdtempSync(join(tmpdir(), 'tablewalk-pq-dir-'));
  try {
    const pqDir = join(tmp, 'parquet-data');
    mkdirSync(pqDir);
    writeFileSync(join(pqDir, 'part-000.parquet'), '');
    assert.equal(maybeStaticImportTarget(pqDir), false);

    const csvDir = join(tmp, 'csv-data');
    mkdirSync(csvDir);
    writeFileSync(join(csvDir, 'orders.csv'), 'id,total\n1,10\n');
    assert.equal(maybeStaticImportTarget(csvDir), true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
