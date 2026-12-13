import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import initSqlJs from 'sql.js';
import { lines, purchases, otherInvoice } from './src/demo/challenge.ts';
import { createDemo } from './src/demo/query.ts';

const { schema, bytes } = JSON.parse(readFileSync(new URL('./dist/demo.json', import.meta.url)));
const execute = createDemo(await initSqlJs(), schema, Buffer.from(bytes, 'base64'));
const query = text => execute({ mode: 'tablewalk', text });
const sql = text => execute({ mode: 'sql', text });

test('the guided walk follows live demo rows through a customer, invoice and product', () => {
  const invoices = query('invoice customer_id.name = "Harbour Freight" show id sort id');
  assert.deepEqual(invoices.rows.flat(), [1001, 1002, 1201, 1240, 1765, 1897]);
  assert.deepEqual(sql(invoices.sql).rows, invoices.rows);
  const items = query(lines(1897));
  assert.equal(items.links.sku, 'product sku');
  assert.ok(items.rows.some(([sku]) => sku === 'SKU-1030'));
  const text = purchases('SKU-1030');
  const result = query(text);
  assert.equal(otherInvoice(text, result), 1765);
  assert.equal(otherInvoice(purchases('SKU-1000'), result), undefined);
  assert.equal(otherInvoice(text, {columns: ['invoice_id'], rows: [[1897], [1897]]}), undefined);
  assert.equal(otherInvoice(text, {columns: ['invoice_id'], rows: [[1765]]}), undefined);
  assert.equal(otherInvoice(text, {columns: ['invoice_id'], rows: [[1897], [3456]]}), 3456);
  assert.ok(query(lines(1765)).rows.some(([sku]) => sku !== 'SKU-1030'));
});

test('the Views and Pages walkthrough agrees with the shipped sample', () => {
  const where = "status = 'issued' AND total > 500";
  assert.deepEqual(sql(`SELECT count(*) FROM invoice WHERE ${where}`).rows, [[225]]);
  assert.deepEqual(sql('SELECT count(*) FROM invoice WHERE customer_id = 1').rows, [[6]]);
  const matches = query('invoice show id, total where customer_id = 1 and status = issued and total > 500 sort total desc');
  assert.deepEqual(matches.rows, [[1897, 29812], [1001, 627.95]]);
  assert.deepEqual(sql(`SELECT sum(total) FROM invoice WHERE customer_id = 1 AND ${where}`).rows, [[30439.95]]);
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

const record = (text, index = 0) =>
  execute({ mode: 'tablewalk', text, offset: index, record: index });

test('a projection keeps hidden keys for the record and returns live counts in both directions', () => {
  const result = record('customer id = 1 show name');
  assert.deepEqual(result.columns, ['name']);
  assert.deepEqual(result.rows, sql(result.sql).rows);
  assert.equal(result.detail.key, '1');
  assert.equal(result.detail.fields.find(field => field.name === 'country_code').value, 'AU');
  assert.equal(record(result.detail.references[0].text).detail.key, 'AU');
  assert.deepEqual(Object.fromEntries(result.detail.related.map(link => [link.table, link.count])),
    { invoice: 6, work_order: 3 });
  for (const link of result.detail.related) assert.equal(query(link.text).rows.length, link.count);
});

test('composite keys reach only shipments for that line, and self-references work both ways', () => {
  const item = record('invoice_line invoice_id = 1001 show sku sort line_no').detail;
  assert.equal(item.key, '1001 / 1');
  const shipments = item.related.find(link => link.table === 'shipment');
  const shipment = record(shipments.text);
  assert.equal(shipment.rows.length, shipments.count);
  assert.equal(record(shipment.detail.references[0].text).detail.key, item.key);
  const reports = record('employee id = 1').detail.related.find(link => link.table === 'employee');
  const report = record(reports.text).detail;
  assert.equal(record(report.references[0].text).detail.key, '1');
});

test('browsing continues across bounded batches and honors explicit limits', () => {
  const second = record('customer show name sort id', 120);
  assert.equal(second.start, 120);
  assert.equal(second.rows.length, 35);
  assert.equal(second.detail.key, '121');
  assert.deepEqual(second.rows, sql(second.sql).rows);
  assert.equal(record('customer sort id limit 121', 120).rows.length, 1);
  assert.equal(record('customer_totals').detail, undefined);
  assert.equal(record('invoice count by status').detail, undefined);
  assert.equal(sql('SELECT 1 AS customer_id').detail, undefined);
});

test('every demo relationship can be followed to a parent and back to matching children', () => {
  for (const { from, name } of schema.foreignKeys) {
    const { rows, columns } = query(from.table);
    const index = rows.findIndex(row => from.columns.every(column => row[columns.indexOf(column)] != null));
    assert.ok(index >= 0, name);
    const child = record(from.table, index).detail;
    const reference = child.references.find(ref => ref.columns.join() === from.columns.join());
    const parent = record(reference.text).detail;
    const children = parent.related.find(link => link.table === from.table && link.columns.join() === from.columns.join());
    assert.ok(children.count > 0, name);
    assert.equal(query(children.text).rows.length, Math.min(children.count, 120), name);
  }
});
