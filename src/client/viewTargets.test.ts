import { expect, it } from 'vitest';
import type { DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import type { CompiledColumn } from '@mistriwork/engine/shared/view.js';
import { drillPlan, targetKey } from './viewTargets.js';

it('resolves the complete primary key by path, including hidden fields and aliases', () => {
  const schema = {
    tables: [
      {
        id: 'invoice',
        columns: [
          { name: 'tenant', primaryKey: true },
          { name: 'id', primaryKey: true },
        ],
      },
    ],
    foreignKeys: [],
  } as unknown as DatabaseSchema;
  const plan = drillPlan(schema, { id: 'v', name: 'Review', base: 'invoice', columns: [{ path: 'id', alias: 'number' }] });
  expect(plan.extras).toEqual(['tenant']);
  const columns = [
    { path: 'id', column: 'id', name: 'number', table: 'invoice' },
    { path: 'tenant', column: 'tenant', name: 'tenant', table: 'invoice' },
  ] as CompiledColumn[];
  const key = (row: Record<string, unknown>) => targetKey(plan.targets[0], columns, row);
  expect(key({ number: '9007199254740993', tenant: 0 })).toEqual({ id: '9007199254740993', tenant: 0 });
  expect(key({ number: 2 })).toBeNull();
  expect(key({ number: null, tenant: 0 })).toBeNull();
  expect(key({ number: 2 ** 54, tenant: 0 })).toBeNull();
  columns[0].aggregate = 'count';
  expect(key({ number: 3, tenant: 0 })).toBeNull();
});
