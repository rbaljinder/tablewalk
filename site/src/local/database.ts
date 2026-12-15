import type { Database, SqlJsStatic, SqlValue } from 'sql.js';
import { display } from '../demo/display.ts';

export const maxBytes = 16 * 1024 * 1024;
const batch = 20;
const quote = (id: string) => '"' + id.replaceAll('"', '""') + '"';
const same = (a: string, b: string) => a.replace(/[A-Z]/g, (c) => c.toLowerCase()) === b.replace(/[A-Z]/g, (c) => c.toLowerCase());
export class Unsupported extends Error {}
type Table = { name: string; columns: string[]; primary: string[] };
type Side = { table: Table; columns: string[] };
type Visit = { table: Table; where: string; params: SqlValue[]; start: number; index?: number };
export type Action = { table: number } | { row: number } | { link: string } | { move: -1 | 1 } | 'rows' | 'back';

// A selected file never supplies SQL. Metadata can supply quoted identifiers,
// and relation values are bound to placeholders. Only visits stay in history.
export function openFile(sqlite: SqlJsStatic, bytes: Uint8Array) {
  if (bytes.length > maxBytes) throw new Unsupported('Choose a SQLite snapshot up to 16 MiB.');
  if (bytes.length < 100 || String.fromCharCode(...bytes.subarray(0, 16)) !== 'SQLite format 3\0')
    throw new Unsupported('Choose an unencrypted SQLite 3 database. Dumps and encrypted files cannot be opened here.');
  const db = new sqlite.Database(bytes);
  try {
    db.run('PRAGMA trusted_schema = OFF; PRAGMA query_only = ON');
    if (db.exec('PRAGMA query_only')[0].values[0][0] !== 1 || db.exec('PRAGMA trusted_schema')[0].values[0][0] !== 0) throw new Error();
    const read = reader(db);
    return { read, close: () => db.close() };
  } catch (error) {
    db.close();
    throw error;
  }
}

function reader(db: Database) {
  const all = (sql: string, params: SqlValue[] = []) => db.exec(sql, params)[0]?.values ?? [];
  // A real table could itself be named pragma_table_list.
  const names = all('PRAGMA main.table_list')
    .filter(([, name, type]) => type === 'table' && !/^sqlite_/i.test(String(name)))
    .map(([, name]) => String(name))
    .sort();
  if (!names.length) throw new Unsupported('No ordinary tables found. Views and virtual tables are skipped.');
  if (names.length > 128) throw new Unsupported('Choose a snapshot with at most 128 tables.');
  const tables = names.map((name): Table => {
    const info = all('PRAGMA main.table_info(' + quote(name) + ')');
    if (!info.length || info.length > 50 || [name, ...info.map((c) => String(c[1]))].some((s) => s.length > 256))
      throw new Unsupported('Use tables with 1–50 ordinary columns and names up to 256 characters.');
    const primary = info
      .filter((c) => c[5])
      .sort((a, b) => Number(a[5]) - Number(b[5]))
      .map((c) => String(c[1]));
    return { name, columns: info.map((c) => String(c[1])), primary };
  });
  const edges: { from: Side; to: Side }[] = [];
  for (const table of tables) {
    const keys = all('PRAGMA main.foreign_key_list(' + quote(table.name) + ')');
    if (keys.length > 128) throw new Unsupported('Choose a smaller schema with fewer foreign keys.');
    for (const row of keys.filter((k) => k[1] === 0)) {
      const target = tables.find((t) => same(t.name, String(row[2])));
      if (!target) continue;
      const parts = keys.filter((k) => k[0] === row[0]).sort((a, b) => Number(a[1]) - Number(b[1]));
      const from = parts.map((k) => table.columns.find((c) => same(c, String(k[3]))));
      const to = parts.map((k, i) => (k[4] === null ? target.primary[i] : target.columns.find((c) => same(c, String(k[4])))));
      if (from.includes(undefined) || to.includes(undefined)) continue;
      edges.push({ from: { table, columns: from as string[] }, to: { table: target, columns: to as string[] } });
    }
  }
  const visit = (table: Table): Visit => ({ table, where: '', params: [], start: 0 });
  let at = visit(tables[0]);
  const history: Visit[] = [];
  let links: Visit[] = [];
  function read(action?: Action) {
    if (action === 'back') at = history.pop() ?? at;
    else if (action === 'rows') at = { ...at, index: undefined };
    else if (action && 'move' in action) {
      const position = Math.max(0, at.start + (at.index ?? 0) + action.move * (at.index === undefined ? batch : 1));
      at = { ...at, start: position - (position % batch), index: at.index === undefined ? undefined : position % batch };
    } else if (action) {
      const next =
        'table' in action ? visit(tables[action.table]) : 'row' in action ? { ...at, index: action.row } : links[Number(action.link)];
      if (!next?.table) throw new Error();
      if (!('row' in action)) {
        if (history.length === 32) history.shift();
        history.push(at);
      }
      at = next;
    }
    links = [];
    const { table, start, index } = at;
    const { name: base, columns } = table;
    // Keep large cells in SQLite. Preserve integer keys beyond JS safe precision.
    const projection = columns.map(quote).map(
      (c) => `
      CASE WHEN typeof(${c}) = 'text' AND instr(${c}, char(0)) > 0
        THEN 'binary' ELSE typeof(${c}) END,
      CASE typeof(${c})
        WHEN 'blob' THEN length(${c})
        WHEN 'integer' THEN CAST(${c} AS TEXT)
        WHEN 'text' THEN substr(${c},1,513)
        ELSE ${c} END`,
    );
    const raw = all('SELECT ' + projection.join(',') + ' FROM main.' + quote(base) + at.where + ' LIMIT ? OFFSET ?', [
      ...at.params,
      batch + 1,
      start,
    ]);
    const rows = raw
      .slice(0, batch)
      .map((r) => columns.map((_, i) => (r[2 * i] === 'blob' ? '[' + r[2 * i + 1] + ' bytes]' : display(r[2 * i + 1]))));
    function describe(i: number) {
      const fields = columns.map((name, j) => ({ name, value: rows[i][j] }));
      const key = table.primary.map((c) => rows[i][columns.indexOf(c)]).join(' / ') || 'Row ' + (start + i + 1);
      const references = [],
        related = [];
      for (const { from, to } of edges) {
        for (const reverse of [false, true]) {
          const [source, target] = reverse ? [to, from] : [from, to];
          if (source.table !== table) continue;
          const indexes = source.columns.map((c) => columns.indexOf(c) * 2);
          const params = indexes.map((j) => raw[i][j + 1]);
          // A shortened value cannot identify another record.
          if (
            indexes.some((j) => ['blob', 'binary'].includes(String(raw[i][j]))) ||
            params.some((v) => v === null || String(v).length > 512)
          )
            continue;
          const where =
            ' WHERE ' +
            target.columns.map((c, n) => quote(c) + (raw[i][indexes[n]] === 'integer' ? ' = CAST(? AS INTEGER)' : ' = ?')).join(' AND ');
          const count = Number(all('SELECT count(*) FROM main.' + quote(target.table.name) + where, params)[0][0]);
          const text = String(links.length);
          links.push({ table: target.table, where, params, start: 0, index: !reverse && count === 1 ? 0 : undefined });
          const link = { table: target.table.name, columns: from.columns, text };
          if (reverse) related.push({ ...link, count });
          else if (count) references.push(link);
        }
      }
      return { fields, key, references, related };
    }
    const detail = index === undefined ? undefined : describe(index);
    return {
      tables: tables.map((t) => t.name),
      back: !!history.length,
      base,
      columns,
      rows,
      start,
      index,
      detail,
      truncated: raw.length > batch,
    };
  }
  return read;
}
export type Page = ReturnType<ReturnType<typeof openFile>['read']>;
