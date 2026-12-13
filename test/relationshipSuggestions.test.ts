import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Registry } from '@mistriwork/engine/host';
import { extractFixture } from '../src/server/fixture.js';
import assert from 'node:assert/strict';
import type { ColumnMeta, DatabaseSchema, TableMeta } from '@mistriwork/engine/shared/schema.js';
import { suggestRelationships } from '../src/shared/relationshipSuggestions.js';
import { withoutBlockedCatalog } from '../src/server/blocklist.js';

const column = (name: string, type = 'INTEGER', primaryKey = false): ColumnMeta => ({ name, type, nullable: false, primaryKey });
const table = (name: string, columns = [column('id', 'INTEGER', true)], schema = ''): TableMeta => ({
  name,
  id: schema ? schema + '.' + name : name,
  schema,
  columns,
  isView: false,
});
const catalog = (tables: TableMeta[]): DatabaseSchema => ({
  label: 'visible',
  dialect: 'sqlite',
  readAt: '',
  tables,
  foreignKeys: [],
});

test('ten known links survive ten misleading names without changing the catalog', () => {
  const names = ['customer', 'store', 'employee', 'invoice', 'product', 'warehouse', 'payment', 'order', 'region', 'country'];
  const expected = names.map((name) => name + '_id');
  const noise = [
    'customer_code',
    'employee_id_copy',
    'archived_store_id',
    'supplier_id',
    'product_ids',
    'id',
    'customerid',
    'country_id2',
    'vendor_id',
    'payment_ref',
  ];
  const schema = catalog([
    table(
      'line',
      [...expected, ...noise].map((name) => column(name)),
    ),
    ...names.map((name, i) => table(i % 2 ? name + 's' : name)),
  ]);
  const before = structuredClone(schema);
  const links = suggestRelationships(schema);
  assert.deepEqual(
    links.map((link) => link.column),
    expected,
  );
  assert.deepEqual(
    links.map((link) => link.target),
    schema.tables.slice(1).map((t) => t.id),
  );
  assert.deepEqual(schema, before);
});

test('ambiguous names, incompatible types, views and incomplete keys are never enough', () => {
  const source = table(
    'line',
    ['invoice', 'store', 'employee', 'vendor', 'location', 'region', 'city', 'customer'].map((n) => column(n + '_id')),
  );
  const schema = catalog([
    source,
    table('invoice'),
    table('invoices'),
    table('store', [column('id', 'text', true)]),
    table('employee', [column('id', 'INTEGER', true), column('tenant', 'INTEGER', true)]),
    table('vendor', [column('id')]),
    { ...table('location'), isView: true },
    table('region', undefined, 'elsewhere'),
    table('city', [column('code', 'INTEGER', true)]),
    table('customer'),
    table('customer', undefined, 'other'),
  ]);
  assert.deepEqual(suggestRelationships(schema), []);
});

test('declared edges including composite keys and blocked metadata stay out of suggestions', () => {
  const schema = catalog([
    table('customer'),
    table('city'),
    table('address', [column('owner', 'INTEGER', true), column('town', 'INTEGER', true)]),
    table('order', [column('customer_id'), column('city_id')]),
  ]);
  schema.foreignKeys.push({
    name: 'fk',
    from: { table: 'order', columns: ['customer_id', 'city_id'] },
    to: { table: 'address', columns: ['owner', 'town'] },
  });
  assert.deepEqual(suggestRelationships(schema), []);
  schema.foreignKeys = [];
  assert.equal(suggestRelationships(schema).length, 2);
  assert.deepEqual(suggestRelationships(withoutBlockedCatalog(schema, { tables: ['city'], fields: { order: ['customer_id'] } })), []);
  assert.deepEqual(suggestRelationships(withoutBlockedCatalog(schema, { tables: ['customer'], fields: { city: ['id'] } })), []);
});

test('large catalogs use metadata alone', (t) => {
  const schema = catalog([table('customer'), ...Array.from({ length: 999 }, (_, i) => table('line_' + i, [column('customer_id')]))]);
  const start = performance.now();
  const found = suggestRelationships(schema);
  t.diagnostic(`1,000 visible tables in ${(performance.now() - start).toFixed(2)} ms, no database adapter`);
  assert.equal(found.length, 999);
});

test('SQLite fixtures follow declared keys only and report both exact and exceeded child limits', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tablewalk-suggestions-'));
  const url = join(dir, 'sample.db');
  const registry = new Registry();
  try {
    const db = new DatabaseSync(url);
    try {
      db.exec(`
        CREATE TABLE customer (id INTEGER PRIMARY KEY);
        CREATE TABLE invoice (id INTEGER PRIMARY KEY, customer_id INTEGER);
        CREATE TABLE payment (id INTEGER PRIMARY KEY, customer_id INTEGER REFERENCES customer(id));
        INSERT INTO customer VALUES (1), (2), (3);
        INSERT INTO invoice VALUES (1, 1);
        INSERT INTO payment (customer_id) VALUES (1),(1),(1),(1), (2),(2),(2),(2),(2), (3),(3),(3),(3),(3),(3);
      `);
    } finally {
      db.close();
    }
    registry.add({ id: 'sample', name: 'sample', url, source: 'config' });
    const { schema, adapter } = await registry.open('sample');
    assert.deepEqual(
      suggestRelationships(schema).map((s) => [s.source, s.target]),
      [['invoice', 'customer']],
    );
    for (const id of [1, 2, 3]) {
      const sample = await extractFixture(adapter, schema, 'customer', { id }, { children: true });
      assert.deepEqual(sample.order, ['customer', 'payment']);
      assert.equal(sample.tables[1].rows.length, id === 1 ? 4 : 5);
      assert.deepEqual(sample.truncated, id === 1 ? undefined : ['payment at 5 rows']);
    }
  } finally {
    await registry.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});
