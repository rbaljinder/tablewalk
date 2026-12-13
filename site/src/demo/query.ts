import { compileView, explainView } from '@mistriwork/engine/shared/view.js';
import { textToView } from '@mistriwork/engine/shared/viewtext.js';
import { compileBreakdown, explainBreakdown } from '@mistriwork/engine/shared/breakdown.js';
import { looksLikeBreakdown, textToBreakdown } from '@mistriwork/engine/shared/breakdowntext.js';
import { ANSI_STYLE } from '@mistriwork/engine/shared/filter.js';
import type { DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import type { Database, SqlJsStatic, SqlValue } from 'sql.js';

export type Query = { mode: 'tablewalk' | 'sql'; text: string };
const maxRows = 120;

function compile(schema: DatabaseSchema, { mode, text }: Query) {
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
  const def = { ...view, limit: view.limit ?? maxRows + 1 };
  return { ...compileView(schema, def, ANSI_STYLE), sql: explainView(schema, def, ANSI_STYLE), base: view.base };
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
  const { text, params, sql, base } = compile(schema, query);
  const rows: ReturnType<typeof display>[][] = [];
  let columns: string[] = [];
  let truncated = false;
  // Step through the statement instead of materializing an unbounded result.
  // The iterator frees each prepared statement as it advances.
  const statements = db.iterateStatements(text);
  for (const stmt of statements) {
    if (statements.getRemainingSQL().trim()) throw new Error('Run one statement at a time.');
    stmt.bind(params as SqlValue[]);
    columns = stmt.getColumnNames();
    if (columns.length > 50) throw new Error('Choose up to 50 columns for the demo.');
    while (stmt.step()) {
      if (rows.length === maxRows) {
        truncated = true;
        break;
      }
      rows.push(stmt.get().map(display));
    }
  }
  const links: Record<string, string> = {};
  for (const { from, to } of schema.foreignKeys) {
    if (from.table === base && from.columns.length === 1) {
      links[from.columns[0]] = to.table + ' ' + to.columns[0];
    }
  }
  return { rows, columns, truncated, sql, base, links };
}

export type Result = ReturnType<typeof execute>;
