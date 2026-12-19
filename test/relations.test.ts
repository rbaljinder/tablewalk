/**
 * Declared virtual relationships (`"relations"` in `tablewalk.json`):
 * parsing, schema decoration via `PolicyRegistry`, MCP tools (`table`, `record`,
 * `path`, `fixture`, `change_impact`), `lint`, `--focus`, and `blocklist` pruning.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, test } from 'node:test';
import { Registry } from '@mistriwork/engine/host';
import { applyDeclaredRelations, formatRelationConfigSnippet, parseRelationsConfig } from '../src/shared/relations.js';
import { lintSchema } from '../src/shared/lint.js';
import { applyExtendedDiskConfig, loadPipedVaultConfig } from '../src/server/cli/vaultConfig.js';
import { runTool } from '../src/server/mcp.js';

const dir = mkdtempSync(join(tmpdir(), 'tablewalk-relations-'));
after(() => rmSync(dir, { recursive: true, force: true }));

function makeFklessDb(name: string): string {
  const file = join(dir, `${name}.sqlite`);
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE customer (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT);
    CREATE TABLE invoice (id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL, total REAL NOT NULL, status TEXT NOT NULL);
    CREATE TABLE secret_audit (id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL, note TEXT);
    INSERT INTO customer (id, name, email) VALUES (1, 'Harbour Freight', 'ops@harbour.test'), (2, 'Dry Creek', 'hi@drycreek.test');
    INSERT INTO invoice (id, customer_id, total, status) VALUES (101, 1, 250.0, 'issued'), (102, 1, 900.0, 'paid'), (103, 2, 45.0, 'issued');
    INSERT INTO secret_audit (id, customer_id, note) VALUES (1, 1, 'internal');
  `);
  db.close();
  return file;
}

describe('declared virtual relationships ("relations")', () => {
  test('parses shorthand, target-PK default, composite keys, and rejects malformed specs', () => {
    const parsed = parseRelationsConfig(
      [
        { from: 'invoice.customer_id', to: 'customer.id' },
        { from: 'invoice.customer_id', to: 'customer', connection: 'app' },
        { from: 'shipment', columns: ['org_id', 'order_id'], to: 'orders', targetColumns: ['org_id', 'id'], name: 'ship_order' },
      ],
      'test.json',
    );
    assert.equal(parsed.length, 3);
    assert.deepEqual(parsed[0], { from: 'invoice', columns: ['customer_id'], to: 'customer', targetColumns: ['id'] });
    assert.deepEqual(parsed[1], { from: 'invoice', columns: ['customer_id'], to: 'customer', connection: 'app' });
    assert.deepEqual(parsed[2], {
      from: 'shipment',
      columns: ['org_id', 'order_id'],
      to: 'orders',
      targetColumns: ['org_id', 'id'],
      name: 'ship_order',
    });

    assert.throws(() => parseRelationsConfig('not-an-array', 'test.json'), /must be an array/);
    assert.throws(() => parseRelationsConfig([{ from: 'invoice', to: 'customer' }], 'test.json'), /must name a column/);
    assert.throws(
      () => parseRelationsConfig([{ from: 'a', columns: ['x', 'y'], to: 'b', targetColumns: ['z'] }], 'test.json'),
      /both sides must match in count/,
    );
  });

  test('formats Explore links promotion snippet cleanly', () => {
    const snippet = formatRelationConfigSnippet({
      from: 'customer',
      fields: ['id'],
      to: 'invoice',
      matches: ['customer_id'],
      reverse: true,
    });
    assert.deepEqual(JSON.parse(snippet), {
      relations: [{ from: 'invoice.customer_id', to: 'customer.id' }],
    });
  });

  test('lights up MCP table, record, path, fixture, change_impact, lint, focus, and blocklist pruning on an FK-less database', async () => {
    const dbFile = makeFklessDb('shop');
    const cfgText = JSON.stringify({
      relations: [
        { from: 'invoice.customer_id', to: 'customer.id' },
        { from: 'secret_audit.customer_id', to: 'customer.id' },
      ],
      blocklist: { tables: ['secret_*'] },
      connections: [{ name: 'shop', url: dbFile }],
    });

    const base = new Registry();
    base.add({ name: 'shop', url: dbFile, source: 'config' });
    const { registry } = applyExtendedDiskConfig(base, cfgText, 'tablewalk.json', true);
    try {
      const { schema } = await registry.open(registry.active!);
      // Blocked table relation is pruned; customer <-> invoice virtual relation stands.
      assert.equal(schema.foreignKeys.length, 1);
      assert.equal(schema.foreignKeys[0].declared, true);
      assert.equal(schema.foreignKeys[0].from.table, 'invoice');
      assert.equal(schema.foreignKeys[0].to.table, 'customer');

      // Lint checks unindexed-foreign-key on the virtual relation, never emits false no-delete-rule, and does not call them unreferenced.
      const findings = lintSchema(schema);
      assert.ok(findings.some((f) => f.rule === 'unindexed-foreign-key' && f.table === 'invoice'));
      assert.equal(
        findings.some((f) => f.rule === 'no-delete-rule'),
        false,
      );
      assert.equal(
        findings.some((f) => f.rule === 'unreferenced-table'),
        false,
      );

      // MCP `table` reports `virtual: true` on both directions.
      const tableRes = await runTool(registry, 'table', { table: 'customer' });
      assert.equal(tableRes.isError, false);
      const tableOut = tableRes.structuredContent as { pointedAtBy: Array<{ table: string; virtual?: boolean }> };
      assert.deepEqual(
        tableOut.pointedAtBy.map((p) => ({ table: p.table, virtual: p.virtual })),
        [{ table: 'invoice', virtual: true }],
      );

      // MCP `record` counts referring rows across the virtual relation.
      const recRes = await runTool(registry, 'record', { table: 'customer', key: { id: 1 }, expand: 5 });
      assert.equal(recRes.isError, false);
      const recOut = recRes.structuredContent as { pointedAtBy: Array<{ table: string; count: number }> };
      assert.deepEqual(
        recOut.pointedAtBy.map((r) => ({ table: r.table, count: r.count })),
        [{ table: 'invoice', count: 2 }],
      );

      // MCP `path` discovers the virtual edge.
      const pathRes = await runTool(registry, 'path', { from: 'customer', to: 'invoice' });
      assert.equal(pathRes.isError, false);
      const pathOut = pathRes.structuredContent as { paths: Array<{ hops: unknown[] }> };
      assert.equal(pathOut.paths.length, 1);

      // MCP `fixture` walks the virtual edge to pull parent customer from an invoice.
      const fixRes = await runTool(registry, 'fixture', { table: 'invoice', key: { id: 101 } });
      assert.equal(fixRes.isError, false);
      const fixOut = fixRes.structuredContent as { tables: Array<{ table: string; rows: unknown[] }> };
      assert.deepEqual(
        fixOut.tables.map((t) => t.table),
        ['customer', 'invoice'],
      );

      // MCP `change_impact` marks the dependent virtual and explains it is not DB-enforced.
      const impactRes = await runTool(registry, 'change_impact', { table: 'customer', column: 'id' });
      assert.equal(impactRes.isError, false);
      const impactOut = impactRes.structuredContent as {
        referencedBy: Array<{ table: string; virtual?: boolean }>;
        notes: string[];
      };
      assert.equal(impactOut.referencedBy[0]?.virtual, true);
      assert.ok(impactOut.notes.some((n) => /virtual relation/i.test(n)));
    } finally {
      await registry.closeAll();
    }
  });

  test('works with piped vault configs and --focus neighborhood discovery over virtual relations', async () => {
    const dbFile = makeFklessDb('focus');
    const cfgPath = join(dir, 'piped.json');
    writeFileSync(
      cfgPath,
      JSON.stringify({
        focus: ['customer'],
        focusHops: 1,
        connections: [
          {
            name: 'focus',
            url: dbFile,
            relations: [{ from: 'invoice.customer_id', to: 'customer' }],
          },
        ],
      }),
    );
    const loaded = await loadPipedVaultConfig(cfgPath, true);
    try {
      const { schema } = await loaded.registry.open(loaded.registry.active!);
      // Focus on `customer` with 1 hop keeps `invoice` via the virtual relation and drops unrelated `secret_audit`.
      const ids = schema.tables.map((t) => t.id).sort();
      assert.deepEqual(ids, ['customer', 'invoice']);
      // Calling applyDeclaredRelations twice never duplicates an existing edge.
      const again = applyDeclaredRelations(schema, [{ from: 'invoice', columns: ['customer_id'], to: 'customer' }]);
      assert.equal(again.foreignKeys.length, 1);
    } finally {
      await loaded.registry.closeAll();
    }
  });
});
