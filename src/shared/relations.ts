/**
 * Declared virtual relationships (`"relations"` in `tablewalk.json`).
 *
 * Many real-world databases — Rails/Django schemas without DB-level foreign keys,
 * PlanetScale/MySQL, ClickHouse, DuckDB/Parquet, or legacy Postgres — omit
 * enforced `FOREIGN KEY` constraints. Declaring them in `tablewalk.json` lights
 * up bidirectional walking, `record` reverse counts, `path`, `fixture`, composed
 * pages, views, and MCP tools on those tables while marking every injected edge
 * `declared: true` so delete impact and schema lint never mistake it for a
 * database-enforced constraint.
 */
import type { DatabaseSchema, ForeignKey, TableMeta } from '@mistriwork/engine/shared/schema.js';

export interface DeclaredRelationSpec {
  /** Source table id (or bare name). */
  from: string;
  /** Source column name(s) on `from`. */
  columns: string[];
  /** Target table id (or bare name). */
  to: string;
  /** Target column name(s) on `to`; when omitted, resolves to `to`'s primary key. */
  targetColumns?: string[];
  /** Optional explicit relation name. */
  name?: string;
  /** Optional connection name or id scope when declared at the top level of `tablewalk.json`. */
  connection?: string;
}

const IDENT = /^[A-Za-z_][A-Za-z0-9_$]*$/;

function parseEndpoint(raw: unknown, explicitCols: unknown, role: 'from' | 'to', where: string): { table: string; columns?: string[] } {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error(`${where}: "${role}" must be a table name or "table.column" string.`);
  }
  const trimmed = raw.trim();
  let table = trimmed;
  let shorthandCol: string | undefined;

  if (explicitCols !== undefined) {
    const list = Array.isArray(explicitCols) ? explicitCols : typeof explicitCols === 'string' ? [explicitCols] : null;
    if (!list || !list.length || list.some((c) => typeof c !== 'string' || !c.trim())) {
      const key = role === 'from' ? 'columns' : 'targetColumns';
      throw new Error(`${where}: "${key}" must be a non-empty list of column names.`);
    }
    return { table, columns: list.map((c) => c.trim()) };
  }

  /* Shorthand: `table.column` or `schema.table.column`. When `role === 'to'`,
     `table` alone is also allowed and resolves to the target table's primary key. */
  const parts = trimmed.split('.');
  if (parts.length >= 2) {
    const last = parts[parts.length - 1]!.trim();
    const head = parts.slice(0, -1).join('.').trim();
    if (!head || !last) {
      throw new Error(`${where}: "${role}" ("${trimmed}") has an empty table or column segment.`);
    }
    if (role === 'from' || IDENT.test(last)) {
      table = head;
      shorthandCol = last;
    }
  }
  if (role === 'from' && !shorthandCol) {
    throw new Error(`${where}: "from" must name a column (e.g. "invoice.customer_id") or supply "columns": ["customer_id"].`);
  }
  return { table, ...(shorthandCol ? { columns: [shorthandCol] } : {}) };
}

/**
 * Parse and validate a `"relations"` array from `tablewalk.json` (top-level or
 * per-connection). Malformed entries fail loudly at startup with the entry index
 * and fix.
 */
export function parseRelationsConfig(raw: unknown, where: string): DeclaredRelationSpec[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new Error(`${where}: "relations" must be an array of { from, to } objects.`);
  }
  const out: DeclaredRelationSpec[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    const label = `${where} relations[${i}]`;
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`${label}: expected an object with "from" and "to".`);
    }
    const rec = item as Record<string, unknown>;
    const fromCols = rec.columns ?? rec.column ?? rec.fromColumns ?? rec.fromColumn;
    const toCols = rec.targetColumns ?? rec.targetColumn ?? rec.toColumns ?? rec.toColumn;
    const from = parseEndpoint(rec.from, fromCols, 'from', label);
    const to = parseEndpoint(rec.to, toCols, 'to', label);
    if (!from.columns?.length) {
      throw new Error(`${label}: "from" must name at least one column.`);
    }
    if (to.columns && to.columns.length !== from.columns.length) {
      throw new Error(
        `${label}: "from" has ${from.columns.length} column(s) but "to" has ${to.columns.length} — both sides must match in count.`,
      );
    }
    if (rec.name !== undefined && (typeof rec.name !== 'string' || !rec.name.trim())) {
      throw new Error(`${label}: "name" must be a non-empty string when given.`);
    }
    if (rec.connection !== undefined && (typeof rec.connection !== 'string' || !rec.connection.trim())) {
      throw new Error(`${label}: "connection" must be a non-empty string when given.`);
    }
    out.push({
      from: from.table,
      columns: from.columns,
      to: to.table,
      ...(to.columns ? { targetColumns: to.columns } : {}),
      ...(typeof rec.name === 'string' && rec.name.trim() ? { name: rec.name.trim() } : {}),
      ...(typeof rec.connection === 'string' && rec.connection.trim() ? { connection: rec.connection.trim() } : {}),
    });
  }
  return out;
}

/** Filter top-level declared relations to those scoped to a connection (or unscoped). */
export function relationsForConnection(
  all: readonly DeclaredRelationSpec[] | undefined,
  connectionId: string,
  connectionName?: string,
): DeclaredRelationSpec[] {
  if (!all?.length) return [];
  return all.filter(
    (r) => !r.connection || r.connection === connectionId || (connectionName !== undefined && r.connection === connectionName),
  );
}

function resolveTable(schema: DatabaseSchema, wanted: string): TableMeta | undefined {
  const exact = schema.tables.find((t) => t.id === wanted);
  if (exact) return exact;
  const lower = wanted.toLowerCase();
  const ciExact = schema.tables.find((t) => t.id.toLowerCase() === lower);
  if (ciExact) return ciExact;
  const byName = schema.tables.filter((t) => t.name.toLowerCase() === lower);
  return byName.length === 1 ? byName[0] : undefined;
}

function resolveColumnName(table: TableMeta, wanted: string): string | undefined {
  const exact = table.columns.find((c) => c.name === wanted);
  if (exact) return exact.name;
  const lower = wanted.toLowerCase();
  return table.columns.find((c) => c.name.toLowerCase() === lower)?.name;
}

function fkSignature(fromTable: string, fromCols: readonly string[], toTable: string, toCols: readonly string[]): string {
  return `${fromTable.toLowerCase()}(${fromCols.map((c) => c.toLowerCase()).join(',')})->${toTable.toLowerCase()}(${toCols.map((c) => c.toLowerCase()).join(',')})`;
}

/**
 * Return a copy of `schema` with valid declared virtual relationships merged into
 * `foreignKeys` (each marked `declared: true`) and single-column `column.references`
 * populated when no database-enforced reference already exists on that column.
 *
 * Relations whose tables or columns are absent on this schema, or that duplicate
 * an existing foreign key, are skipped cleanly.
 */
export function applyDeclaredRelations(schema: DatabaseSchema, specs: readonly DeclaredRelationSpec[]): DatabaseSchema {
  if (!specs.length) return schema;
  const existing = new Set(schema.foreignKeys.map((fk) => fkSignature(fk.from.table, fk.from.columns, fk.to.table, fk.to.columns)));
  const addedFks: ForeignKey[] = [];
  const columnRefs = new Map<string, Map<string, { table: string; column: string }>>();

  for (const spec of specs) {
    /* Support both `schema.table` + `columns` AND `schema.table.col` shorthand where
       `from` might have parsed as `schema` + `table` when `to` was `schema.table` (no col). */
    const fromTable = resolveTable(schema, spec.from);
    let toTable = resolveTable(schema, spec.to);
    let targetCols = spec.targetColumns;
    if (!toTable && spec.targetColumns?.length === 1) {
      /* `to: "public.customer"` without a column would have split into table="public", col="customer". */
      const qualified = `${spec.to}.${spec.targetColumns[0]}`;
      const match = resolveTable(schema, qualified);
      if (match) {
        toTable = match;
        targetCols = undefined;
      }
    }
    if (!fromTable || !toTable) continue;

    const fromCols = spec.columns.map((c) => resolveColumnName(fromTable, c));
    if (fromCols.some((c) => !c)) continue;
    const resolvedFromCols = fromCols as string[];

    let resolvedToCols: string[];
    if (targetCols?.length) {
      const mapped = targetCols.map((c) => resolveColumnName(toTable, c));
      if (mapped.some((c) => !c)) continue;
      resolvedToCols = mapped as string[];
    } else {
      const pk = toTable.columns.filter((c) => c.primaryKey).map((c) => c.name);
      if (!pk.length || pk.length !== resolvedFromCols.length) continue;
      resolvedToCols = pk;
    }

    const sig = fkSignature(fromTable.id, resolvedFromCols, toTable.id, resolvedToCols);
    if (existing.has(sig)) continue;
    existing.add(sig);

    const name = spec.name ?? `virtual_${fromTable.name}_${resolvedFromCols.join('_')}_to_${toTable.name}`;
    addedFks.push({
      name,
      from: { table: fromTable.id, columns: resolvedFromCols },
      to: { table: toTable.id, columns: resolvedToCols },
      declared: true,
    });

    if (resolvedFromCols.length === 1) {
      let byCol = columnRefs.get(fromTable.id);
      if (!byCol) {
        byCol = new Map();
        columnRefs.set(fromTable.id, byCol);
      }
      if (!byCol.has(resolvedFromCols[0]!)) {
        byCol.set(resolvedFromCols[0]!, { table: toTable.id, column: resolvedToCols[0]! });
      }
    }
  }

  if (!addedFks.length) return schema;

  const tables = schema.tables.map((table) => {
    const refs = columnRefs.get(table.id);
    if (!refs) return table;
    return {
      ...table,
      columns: table.columns.map((col) => {
        if (col.references) return col;
        const ref = refs.get(col.name);
        return ref ? { ...col, references: ref } : col;
      }),
    };
  });

  return {
    ...schema,
    tables,
    foreignKeys: [...schema.foreignKeys, ...addedFks],
  };
}

/**
 * Format a ready-to-paste `"relations"` JSON snippet for `tablewalk.json`
 * (used by Explore links to promote a discovered relationship into config).
 */
export function formatRelationConfigSnippet(edge: {
  from: string;
  fields: readonly string[];
  to: string;
  matches: readonly string[];
  reverse?: boolean;
}): string {
  const sourceTable = edge.reverse ? edge.to : edge.from;
  const sourceCols = edge.reverse ? edge.matches : edge.fields;
  const targetTable = edge.reverse ? edge.from : edge.to;
  const targetCols = edge.reverse ? edge.fields : edge.matches;
  const entry =
    sourceCols.length === 1 && targetCols.length === 1
      ? { from: `${sourceTable}.${sourceCols[0]}`, to: `${targetTable}.${targetCols[0]}` }
      : { from: sourceTable, columns: [...sourceCols], to: targetTable, targetColumns: [...targetCols] };
  return JSON.stringify({ relations: [entry] }, null, 2);
}
