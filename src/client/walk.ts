import { primaryKey, type DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import { suggestRelationships } from '../shared/relationshipSuggestions.js';

export type Step = {
  from: string;
  to: string;
  fields: string[];
  matches: string[];
  reverse: boolean;
  temporary: boolean;
};
export type RecordEntry = { kind: string; table: string; key: Record<string, unknown>; walkStep?: string };
export const idFor = (step: Step) =>
  JSON.stringify(step.reverse ? [step.to, step.matches, step.from, step.fields] : [step.from, step.fields, step.to, step.matches]);
export const describe = (step: Step) =>
  step.fields.map((field, i) => step.from + '.' + field + (step.reverse ? ' ← ' : ' → ') + step.to + '.' + step.matches[i]).join(' · ');

export function links(schema: DatabaseSchema) {
  const edges: Step[] = schema.foreignKeys.map(({ from, to }) => ({
    from: from.table,
    fields: from.columns,
    to: to.table,
    matches: to.columns,
    reverse: false,
    temporary: false,
  }));
  for (const { source, column, target, key } of suggestRelationships(schema))
    edges.push({ from: source, fields: [column], to: target, matches: [key], reverse: false, temporary: true });
  const tables = new Map(schema.tables.map((t) => [t.id, t]));
  return edges
    .filter(
      (e) =>
        e.fields.length &&
        e.fields.length === e.matches.length &&
        e.fields.every((f) => tables.get(e.from)?.columns.some((c) => c.name === f)) &&
        e.matches.every((f) => tables.get(e.to)?.columns.some((c) => c.name === f)),
    )
    .flatMap((e) => [
      e,
      {
        ...e,
        from: e.to,
        fields: e.matches,
        to: e.from,
        matches: e.fields,
        reverse: true,
      },
    ]);
}

// Preserve actual record order. Never substitute the shortest route between two tables.
// Bookmarks keep keys but can lose the chosen role, so ambiguous hops stop translation.
export function route(stack: RecordEntry[], edges: Step[], confirmed: Set<string>) {
  const hops: Step[] = [];
  let ambiguous = false;
  for (let i = stack.length - 1; i > 0; i--) {
    const a = stack[i - 1],
      b = stack[i];
    if (a.kind !== 'row' || b.kind !== 'row') break;
    const choices = edges.filter(
      (e) =>
        e.from === a.table &&
        e.to === b.table &&
        (!e.temporary || confirmed.has(idFor(e))) &&
        (b.walkStep ? b.walkStep === JSON.stringify(e) : !e.temporary),
    );
    if (choices.length !== 1) {
      ambiguous = true;
      break;
    }
    hops.unshift(choices[0]);
  }
  return { hops, ambiguous };
}
export const validValue = (v: unknown): v is string | number =>
  typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v) && (!Number.isInteger(v) || Number.isSafeInteger(v)));
export function keyFor(schema: DatabaseSchema, table: string, row: Record<string, unknown>) {
  const meta = schema.tables.find((t) => t.id === table);
  const fields = meta ? primaryKey(meta) : [];
  if (!fields.length || fields.some((k) => !Object.hasOwn(row, k) || !validValue(row[k]))) return null;
  return Object.fromEntries(fields.map((k) => [k, row[k]]));
}
export function queryPrefix(hops: Step[]) {
  const start = hops[0]?.from;
  if (
    !start ||
    !/^[a-z_]\w*(\.[a-z_]\w*)?$/i.test(start) ||
    hops.some((h) => h.reverse || h.temporary || h.fields.length !== 1 || !/^[a-z_]\w*$/i.test(h.fields[0]))
  )
    return;
  return start + ' ' + hops.map((h) => h.fields[0]).join('.') + '.';
}
