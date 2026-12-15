import type { DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import { hopsFrom, type ViewDef } from '@mistriwork/engine/shared/view.js';
import { quoteValue } from '@mistriwork/engine/shared/query.js';
import { textToView } from '@mistriwork/engine/shared/viewtext.js';

// Persist an allowlist of structural fields. Saved views can also contain the
// original query, literals, aliases, annotations and connection information.
export type Read = { base: string; path: string; op: string; columns: string[]; order: string[]; limit: number };
export type Investigation = { name: string; parameter: string; reads: Read[] };
const pathPattern = /^[a-z_]\w*(\.[a-z_]\w*)*$/i;
const operators = ['=', '!=', '>', '<', '>=', '<=', 'contains', 'startsWith', 'endsWith'];
export const singleRead = (base: string, path: string): Read => ({ base, path, op: '=', columns: [], order: [], limit: 20 });

export function fromView(view: ViewDef): Read | undefined {
  const groups = view.filter?.groups;
  if (!groups || groups.length !== 1 || groups[0].length !== 1 || view.aggregates?.length || view.lanes) return;
  const { path, op, other, value } = groups[0][0];
  if (!operators.includes(op) || other || value === undefined || Array.isArray(value) || !pathPattern.test(path)) return;
  const columns = view.columns.map((c) => c.path);
  if (columns.some((c) => !pathPattern.test(c)) || view.orderBy?.some((o) => !pathPattern.test(o.path) || o.near !== undefined)) return;
  return {
    base: view.base,
    path,
    op,
    columns,
    order: (view.orderBy ?? []).map((o) => o.path + ' ' + o.direction),
    limit: Math.min(view.limit ?? 20, 20),
  };
}

export function fieldFor(schema: DatabaseSchema, base: string, path: string) {
  if (!pathPattern.test(path) || !pathPattern.test(base)) return;
  const parts = path.split('.');
  const column = parts.pop();
  let table = base;
  for (const part of parts) {
    if (!schema.tables.some((t) => t.id === table)) return;
    const next = hopsFrom(schema, table).filter((h) => h.name === part);
    if (next.length !== 1) return;
    table = next[0].target;
  }
  return schema.tables.find((t) => t.id === table)?.columns.find((c) => c.name === column);
}

// Each related step independently applies the same input. No result row
// becomes a parameter for another step. Use only named forward paths.
export function related(schema: DatabaseSchema, read: Read) {
  const choices: Read[] = [];
  if (read.op !== '=') return choices;
  for (const t of schema.tables) {
    for (const hop of hopsFrom(schema, t.id)) {
      if (hop.target !== read.base || !pathPattern.test(hop.name)) continue;
      const path =
        hop.fk.to.columns.length === 1 && hop.fk.to.columns[0] === read.path ? hop.fk.from.columns[0] : hop.name + '.' + read.path;
      if (pathPattern.test(path)) choices.push(singleRead(t.id, path));
    }
  }
  return choices;
}

export function statement(read: Read, literal: string) {
  const { base, columns, order, path, op, limit } = read;
  return (
    base +
    (columns.length ? ' show ' + columns.join(', ') + ' where' : '') +
    ' ' +
    path +
    ' ' +
    op +
    ' ' +
    literal +
    (order.length ? ' sort ' + order.join(', ') : '') +
    ' limit ' +
    limit
  );
}
export function bind(schema: DatabaseSchema, read: Read, input: string) {
  const field = fieldFor(schema, read.base, read.path);
  if (
    !field ||
    !operators.includes(read.op) ||
    !Number.isInteger(read.limit) ||
    read.limit < 1 ||
    read.limit > 20 ||
    read.columns.some((c) => !fieldFor(schema, read.base, c)) ||
    read.order.some((o) => !/^\w+(\.\w+)* (asc|desc)$/i.test(o) || !fieldFor(schema, read.base, o.split(' ')[0]))
  )
    return;
  if (!input.trim() || input.includes('\0') || /[\r\n]/.test(input)) return;
  const numeric = /^(tinyint|smallint|bigint|int(eger)?|real|float|double|numeric|decimal|number)/i.test(field.type);
  if (numeric && (!/^-?\d+(\.\d+)?$/.test(input) || !Number.isFinite(+input))) return;
  const q = statement(read, quoteValue(input));
  const parsed = textToView(schema, q);
  if (parsed.errors.length || parsed.view?.base !== read.base) return;
  return q;
}
