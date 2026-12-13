import { primaryKey, type DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import { hopsFrom, type CompiledColumn, type ViewDef } from '@mistriwork/engine/shared/view.js';

// Enrich the same query that supplies the displayed rows. Never join a second
// result by row index or infer identity from the visible text of a cell.
export function drillPlan(schema: DatabaseSchema, view: ViewDef) {
  const keys = (id: string) => {
    const table = schema.tables.find((t) => t.id === id);
    return table ? primaryKey(table) : [];
  };
  const own = keys(view.base);
  const targets = [{ table: view.base, fields: own, paths: own, via: '' }];
  for (const hop of hopsFrom(schema, view.base)) {
    if (!view.columns.some((c) => c.path.startsWith(hop.name + '.') || hop.fk.from.columns.includes(c.path))) continue;
    const fields = keys(hop.target);
    if (!fields.length || fields.length !== hop.fk.to.columns.length || !fields.every((k) => hop.fk.to.columns.includes(k))) continue;
    targets.push({ table: hop.target, fields, paths: fields.map((k) => hop.name + '.' + k), via: hop.name });
  }
  const extras = [...new Set(targets.flatMap((t) => t.paths))].filter((path) => !view.columns.some((c) => c.path === path));
  return { targets, extras, view: { ...view, columns: [...view.columns, ...extras.map((path) => ({ path }))] } };
}

export function targetKey(
  target: ReturnType<typeof drillPlan>['targets'][number],
  resolved: CompiledColumn[],
  row: Record<string, unknown>,
) {
  if (!target.fields.length) return null;
  const pairs: Array<[string, string | number]> = [];
  for (const [i, path] of target.paths.entries()) {
    const column = resolved.find((c) => !c.aggregate && c.path === path && c.table === target.table && c.column === target.fields[i]);
    if (!column || !Object.hasOwn(row, column.name)) return null;
    const value = row[column.name];
    if (typeof value !== 'string' && (typeof value !== 'number' || !Number.isSafeInteger(value))) return null;
    pairs.push([target.fields[i], value]);
  }
  return Object.fromEntries(pairs);
}
