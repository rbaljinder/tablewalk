import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import initSqlJs from 'sql.js';
import { openFile, maxBytes } from './src/local/database.ts';
import { createDemo } from './src/demo/query.ts';

const sqlite = await initSqlJs();
const seed = JSON.parse(readFileSync(new URL('./dist/demo.json', import.meta.url)));
const bytes = Buffer.from(seed.bytes, 'base64');
function fixture(sql) {
  const db = new sqlite.Database();
  try {
    db.run(sql);
    return db.export();
  } finally {
    db.close();
  }
}

test('the local file and the sample query worker agree on keys, labels and relationships', () => {
  const demo = createDemo(sqlite, seed.schema, bytes);
  const { read, close } = openFile(sqlite, bytes);
  try {
    const { tables } = read();
    let empty = false;
    for (const name of ['customer', 'invoice_line', 'shipment', 'employee']) {
      const list = read({ table: tables.indexOf(name) });
      const local = read({ row: 0 }).detail;
      const remote = demo({ mode: 'tablewalk', text: name, record: 0 }).detail;
      assert.equal(local.key, remote.key);
      const label = (detail) => detail.fields.find((f) => ['name', 'reference'].includes(f.name))?.value;
      assert.equal(label(local), label(remote));
      const strip = ({ text, ...link }) => link;
      for (const type of ['references', 'related']) assert.deepEqual(local[type].map(strip), remote[type].map(strip));
      for (const ref of local.references) {
        const parent = read({ link: ref.text });
        assert.equal(parent.base, ref.table);
        assert.equal(read('back').detail.key, local.key);
      }
      assert.equal(read('rows').base, list.base);
    }
    const staff = read({ table: tables.indexOf('employee') });
    for (let row = 0; row < staff.rows.length; row++) {
      if (read({ row }).detail.related.some((r) => r.count === 0)) {
        empty = true;
        break;
      }
    }
    assert.ok(empty);
  } finally {
    close();
  }
});

test('implicit composite keys, exact integers, quoted names and bounded pages', () => {
  const bytes = fixture(`
    CREATE TABLE "odd""table" (a INTEGER,b TEXT, PRIMARY KEY(b,a));
    CREATE TABLE child (x,y, FOREIGN KEY(x,y) REFERENCES "odd""table");
    CREATE VIEW v AS SELECT * FROM child;
    INSERT INTO "odd""table" VALUES (9007199254740993,'x'),(9007199254740992,'x');
    INSERT INTO child VALUES ('x',9007199254740993), (NULL,1);
    CREATE TABLE paged (n INTEGER PRIMARY KEY, data BLOB);
    WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<21)
    INSERT INTO paged SELECT n,zeroblob(512) FROM seq;`);
  const { read, close } = openFile(sqlite, bytes);
  try {
    assert.deepEqual(read().tables, ['child', 'odd"table', 'paged']);
    const child = read({ row: 0 }).detail;
    const parent = read({ link: child.references[0].text }).detail;
    assert.equal(parent.key, 'x / 9007199254740993');
    assert.equal(read({ link: parent.related[0].text }).rows.length, 1);
    read({ table: 0 });
    assert.equal(read({ row: 1 }).detail.references.length, 0);
    assert.equal(read({ table: 2 }).rows.length, 20);
    assert.deepEqual(read({ move: 1 }).rows, [['21', '[512 bytes]']]);
    assert.equal(read({ move: -1 }).start, 0);
  } finally {
    close();
  }
});

test('reject unsupported files, ignore views and avoid evaluating virtual columns', () => {
  assert.throws(() => openFile(sqlite, new Uint8Array(maxBytes + 1)), /16 MiB/);
  assert.throws(() => openFile(sqlite, new Uint8Array(100)), /unencrypted/);
  assert.throws(() => openFile(sqlite, bytes.subarray(0, 300)));
  assert.throws(() => openFile(sqlite, fixture('CREATE VIEW fake AS SELECT 1')), /ordinary tables/);
  const file = openFile(sqlite, fixture('CREATE TABLE sample(id INTEGER, generated AS (id+1)); INSERT INTO sample VALUES(3)'));
  assert.deepEqual(file.read().columns, ['id']);
  file.close();
});
