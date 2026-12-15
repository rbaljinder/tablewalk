import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describe, queryPrefix, route, idFor, type Step } from '../src/client/walk.js';
const link: Step = {
  from: 'shipment',
  fields: ['invoice_id', 'line_no'],
  matches: ['id', 'line'],
  to: 'item',
  reverse: false,
  temporary: false,
};
const stack = ['shipment', 'item'].map((table) => ({ kind: 'row', table, key: { id: 1 } }));
test('a composite hop explains each column and does not offer a partial query', () => {
  assert.equal(describe(link), 'shipment.invoice_id → item.id · shipment.line_no → item.line');
  assert.equal(queryPrefix([link]), undefined);
  assert.equal(queryPrefix([{ ...link, reverse: true, fields: ['shipment_id'] }]), undefined);
  assert.equal(route(stack, [link, link], new Set()).ambiguous, true);
});
test('session links require both confirmation and explicit selection, and cannot generate joins', () => {
  const step = { ...link, temporary: true, fields: ['item_id'], matches: ['id'] };
  const confirmed = new Set([idFor(step)]);
  const walked = [stack[0], { ...stack[1], walkStep: JSON.stringify(step) }];
  assert.deepEqual(route(walked, [step], confirmed).hops, [step]);
  assert.deepEqual(route(stack, [step], confirmed).hops, []);
  assert.deepEqual(route(walked, [step], new Set()).hops, []);
  assert.equal(queryPrefix([step]), undefined);
});
