import { compileView, sqlLiteral } from '@mistriwork/engine/shared/view.js';
import { textToView } from '@mistriwork/engine/shared/viewtext.js';
import { compileBreakdown, explainBreakdown } from '@mistriwork/engine/shared/breakdown.js';
import { looksLikeBreakdown, textToBreakdown } from '@mistriwork/engine/shared/breakdowntext.js';
import { ANSI_STYLE } from '@mistriwork/engine/shared/filter.js';
import type { DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import type { Database, SqlJsStatic, SqlValue } from 'sql.js';

export type Query = { mode: 'tablewalk' | 'sql'; text: string; record?: number; offset?: number };
const maxRows = 120;

function compile(schema: DatabaseSchema, { mode, text }: Query, start: number) {
  if (mode === 'sql') {
    if (!/^\s*(select|with)\b/i.test(text)) throw new Error('This read-only demo accepts SELECT and WITH queries.');
    return { text, params: [], sql: text, base: '' };
  }
  if (looksLikeBreakdown(text)) {
    const { breakdown, errors } = textToBreakdown(schema, text);
    if (errors.length || !breakdown) throw new Error(errors[0]?.message || 'Check the grouping and measure.');
    const def = { ...breakdown, limit: breakdown.limit ?? maxRows + 1 };
    return { ...compileBreakdown(schema, def, ANSI_STYLE), sql: explainBreakdown(schema, def, ANSI_STYLE), base: '' };
  }
  const { view, errors } = textToView(schema, text);
  if (errors.length || !view) throw new Error(errors[0]?.message || 'Start with a table name.');
  const def = { ...view, limit: view.limit === undefined ? maxRows + 1 : Math.min(maxRows + 1, view.limit - start) };
  // Fetch missing key columns alongside a projection so even a query like
  // "customer show name" can open the correct record. Keep them out of the grid.
  const keys = schema.tables.find(t => t.id === view.base)!.columns.filter(c => c.primaryKey);
  const extra = def.columns.length ? keys.filter(key => !def.columns.some(c => c.path === key.name)) : [];
  const columns = [...def.columns, ...extra.map(key => ({ path: key.name }))];
  const compiled = compileView(schema, { ...def, columns }, ANSI_STYLE, start);
  // Render SQL for the visible projection, including the current batch offset.
  const visible = extra.length ? compileView(schema, def, ANSI_STYLE, start) : compiled;
  let param = 0;
  const sql = visible.text.replace(/\?/g, () => sqlLiteral(visible.params[param++]));
  const keyIndexes = keys.map(key => compiled.columns.findIndex(c => c.path === key.name));
  const hidden = compiled.columns.flatMap((c, i) => extra.some(key => key.name === c.path) ? [i] : []);
  return { ...compiled, sql, base: view.base, keyIndexes, hidden };
}

function display(value: SqlValue) {
  if (value instanceof Uint8Array) return '[' + value.length + ' bytes]';
  if (typeof value === 'string' && value.length > 512) return value.slice(0, 512) + '…';
  return value;
}

// Only the immutable seed survives between queries. Even preparing a second
// statement can change connection settings for some SQLite pragmas.
export function createDemo(sqlite: SqlJsStatic, schema: DatabaseSchema, bytes: Uint8Array) {
  return (query: Query) => {
    const db = new sqlite.Database(bytes);
    try {
      db.run('PRAGMA query_only = ON');
      return execute(db, schema, query);
    } finally {
      db.close();
    }
  };
}

function execute(db: Database, schema: DatabaseSchema, query: Query) {
  // Page table reads in bounded batches. SQL and grouped results remain capped.
  const start = query.mode === 'tablewalk' && !looksLikeBreakdown(query.text)
    ? Math.floor((query.offset ?? 0) / maxRows) * maxRows : 0;
  const plan = compile(schema, query, start);
  const { text, params, sql, base } = plan;
  const hidden = 'hidden' in plan ? plan.hidden : [];
  const visible = (_: unknown, index: number) => !hidden.includes(index);
  let key: SqlValue[] = [];
  const rows: ReturnType<typeof display>[][] = [];
  let columns: string[] = [];
  let truncated = false;
  // Step through the statement instead of materializing an unbounded result.
  // The iterator frees each prepared statement as it advances.
  const statements = db.iterateStatements(text);
  for (const stmt of statements) {
    if (statements.getRemainingSQL().trim()) throw new Error('Run one statement at a time.');
    stmt.bind(params as SqlValue[]);
    columns = stmt.getColumnNames().filter(visible);
    if (columns.length > 50) throw new Error('Choose up to 50 columns for the demo.');
    while (stmt.step()) {
      if (rows.length === maxRows) {
        truncated = true;
        break;
      }
      const row = stmt.get();
      if (query.record === start + rows.length && 'keyIndexes' in plan) key = plan.keyIndexes.map(i => row[i]);
      rows.push(row.filter(visible).map(display));
    }
  }
  const links: Record<string, string> = {};
  const primary: string[] = [];
  if ('keyIndexes' in plan) {
    for (const column of plan.columns.filter(visible)) {
      if (column.hops !== 0) continue;
      if (column.primaryKey) primary.push(column.name);
      const fk = schema.foreignKeys.find(({ from }) =>
        from.table === base && from.columns.length === 1 && from.columns[0] === column.column);
      if (fk) links[column.name] = fk.to.table + ' ' + fk.to.columns[0];
    }
  }
  const detail = key.length ? readRecord(db, schema, base, key) : undefined;
  return { rows, columns, truncated, sql, base, links, primary, detail, start };
}

// Identifiers come exclusively from the seeded catalog. Bind every value,
// including all the parts of a composite key, in the same order as the FK.
function readRecord(db: Database, schema: DatabaseSchema, base: string, key: SqlValue[]) {
  const table = schema.tables.find(t => t.id === base)!;
  const primary = table.columns.filter(c => c.primaryKey).map(c => c.name);
  const quote = (name: string) => '"' + name.replaceAll('"', '""') + '"';
  const where = (names: string[]) => names.map(name => quote(name) + ' = ?').join(' AND ');
  const [row] = db.exec('SELECT * FROM ' + quote(table.name) + ' WHERE ' + where(primary), key);
  if (!row) throw new Error('This record could not be found.');
  const fields = row.columns.map((name, i) => ({ name, value: display(row.values[0][i]) }));
  const related = [];
  const references = [];
  for (const { from, to } of schema.foreignKeys) {
    // A self-reference is both an outgoing link and an incoming relationship.
    for (const reverse of [false, true]) {
      const [source, target] = reverse ? [to, from] : [from, to];
      if (source.table !== base) continue;
      const values = source.columns.map(name => row.values[0][row.columns.indexOf(name)]);
      if (values.some(value => value == null)) continue;
      const filter = target.columns.map((name, i) => name + ' = ' + JSON.stringify(values[i])).join(' and ');
      const link = { table: target.table, columns: from.columns, text: target.table + ' ' + filter };
      if (reverse) {
        const sql = 'SELECT COUNT(*) FROM ' + quote(target.table) + ' WHERE ' + where(target.columns);
        const count = Number(db.exec(sql, values)[0].values[0][0]);
        related.push({ ...link, count });
      } else {
        references.push(link);
      }
    }
  }
  return { fields, key: key.join(' / '), references, related };
}

export type Result = ReturnType<typeof execute>;
