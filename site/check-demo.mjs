import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import initSqlJs from 'sql.js';
import { createDemo } from './src/demo/query.ts';

const { schema, bytes } = JSON.parse(readFileSync(new URL('./dist/demo.json', import.meta.url)));
const execute = createDemo(await initSqlJs(), schema, Buffer.from(bytes, 'base64'));
const query = text => execute({ mode: 'tablewalk', text });
const sql = text => execute({ mode: 'sql', text });

test('the guided walk follows live demo rows through a customer, invoice and product', () => {
  const invoices = query('invoice customer_id.name = "Harbour Freight" show id sort id');
  assert.deepEqual(invoices.rows.flat(), [1001, 1002, 1201, 1240, 1765, 1897]);
  assert.deepEqual(sql(invoices.sql).rows, invoices.rows);
  const items = query('invoice_line invoice_id = 1897 show sku, sku.name sort line_no');
  assert.equal(items.links.sku, 'product sku');
  assert.ok(items.rows.some(([sku]) => sku === 'SKU-1030'));
  const purchases = query('invoice_line invoice_id.customer_id = 1 and sku = "SKU-1030" show invoice_id sort invoice_id');
  assert.deepEqual(purchases.rows.flat(), [1765, 1897]);
});

test('the chart and editable SQL agree with the product tour', () => {
  const countries = query('invoice sum total as billed, count by customer_id.country_code.name as country sort billed desc');
  assert.deepEqual(countries.rows[0], ['India', 792637, 72]);
  assert.deepEqual(sql(countries.sql).rows, countries.rows);
});

test('the invoice counts cover all four statuses', () => {
  const counts = query('invoice count by status');
  assert.deepEqual(Object.fromEntries(counts.rows), { draft: 102, issued: 233, paid: 536, void: 36 });
  assert.deepEqual(sql(counts.sql).rows, counts.rows);
});

test('queries are single, read-only and independent', () => {
  assert.throws(() => sql('DELETE FROM invoice'), /read-only/);
  assert.throws(() => sql('SELECT 1; PRAGMA query_only = OFF'), /one statement/);
  assert.throws(() => sql('WITH p AS (SELECT 1) DELETE FROM invoice'), /readonly/);
  assert.deepEqual(sql("SELECT ';' AS literal, COUNT(*) FROM invoice;").rows, [[';', 907]]);
  assert.throws(() => query('missing_table'), /No table/);
  assert.equal(query('invoice limit 3').rows.length, 3);
  assert.equal(sql('SELECT * FROM invoice').truncated, true);
});
