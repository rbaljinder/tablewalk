/**
 * Shared read-only investigation runbooks:
 *   - Reusable multi-step parameterized queries (up to 6 steps)
 *   - Optional step-to-step chaining (`fromStep: { step, column }`)
 *   - `tablewalk.json` `"investigations"` parsing & validation
 *   - Safe query binding validated against the live schema via `textToView`
 *
 * Pure TypeScript with zero Node or DOM dependencies so both the server
 * (MCP shelf, CLI `--investigation`, HTTP) and browser (`Investigations.tsx`)
 * enforce the exact same validation and query-compilation rules.
 */
import type { DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import { hopsFrom, type ViewDef } from '@mistriwork/engine/shared/view.js';
import { quoteValue } from '@mistriwork/engine/shared/query.js';
import { textToView } from '@mistriwork/engine/shared/viewtext.js';

export type StepSource = {
  /** Zero-based index of an earlier step (`0 <= step < currentIndex`). */
  step: number;
  /** Column name read from that earlier step's returned rows. */
  column: string;
};

// Persist an allowlist of structural fields. Saved views can also contain the
// original query, literals, aliases, annotations and connection information.
export type Read = {
  base: string;
  path: string;
  op: string;
  columns: string[];
  order: string[];
  limit: number;
  fromStep?: StepSource;
};

export type Investigation = {
  name: string;
  parameter: string;
  reads: Read[];
  description?: string;
  connection?: string;
  source?: 'config' | 'browser';
};

export const MAX_INVESTIGATION_STEPS = 6;
export const MAX_INVESTIGATION_LIMIT = 20;
const pathPattern = /^[a-z_]\w*(\.[a-z_]\w*)*$/i;
const identPattern = /^[a-z_]\w*$/i;
const operators = ['=', '!=', '>', '<', '>=', '<=', 'contains', 'startsWith', 'endsWith'];

export const singleRead = (base: string, path: string, fromStep?: StepSource): Read => ({
  base,
  path,
  op: '=',
  columns: [],
  order: [],
  limit: 20,
  ...(fromStep ? { fromStep } : {}),
});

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
    limit: Math.min(view.limit ?? 20, MAX_INVESTIGATION_LIMIT),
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

// Each related step can either reuse the root input or chain from a key column of the prior step.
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

/** Suggest child/parent chained steps from `stepIndex` using declared or virtual FKs. */
export function chainedRelated(schema: DatabaseSchema, baseTable: string, stepIndex: number): Read[] {
  const choices: Read[] = [];
  const seen = new Set<string>();
  const base = schema.tables.find((t) => t.id === baseTable);
  if (!base) return choices;

  /* Incoming FKs: child table points at baseTable -> chain baseTable.<toCol> into child.<fromCol>. */
  for (const fk of schema.foreignKeys) {
    if (fk.to.table === baseTable && fk.from.columns.length === 1 && fk.to.columns.length === 1) {
      const fromCol = fk.from.columns[0]!;
      const toCol = fk.to.columns[0]!;
      if (!pathPattern.test(fk.from.table) || !identPattern.test(fromCol) || !identPattern.test(toCol)) continue;
      const sig = `${fk.from.table}:${fromCol}<-${stepIndex}:${toCol}`;
      if (seen.has(sig)) continue;
      seen.add(sig);
      choices.push(singleRead(fk.from.table, fromCol, { step: stepIndex, column: toCol }));
    }
    /* Outgoing FKs: baseTable points at parent -> chain baseTable.<fromCol> into parent.<toCol>. */
    if (fk.from.table === baseTable && fk.from.columns.length === 1 && fk.to.columns.length === 1) {
      const fromCol = fk.from.columns[0]!;
      const toCol = fk.to.columns[0]!;
      if (!pathPattern.test(fk.to.table) || !identPattern.test(fromCol) || !identPattern.test(toCol)) continue;
      const sig = `${fk.to.table}:${toCol}<-${stepIndex}:${fromCol}`;
      if (seen.has(sig)) continue;
      seen.add(sig);
      choices.push(singleRead(fk.to.table, toCol, { step: stepIndex, column: fromCol }));
    }
  }
  return choices;
}

export function statement(read: Read, literal: string, opOverride?: string) {
  const { base, columns, order, path, op, limit } = read;
  return (
    base +
    (columns.length ? ' show ' + columns.join(', ') + ' where' : '') +
    ' ' +
    path +
    ' ' +
    (opOverride ?? op) +
    ' ' +
    literal +
    (order.length ? ' sort ' + order.join(', ') : '') +
    ' limit ' +
    limit
  );
}

function validateReadShape(schema: DatabaseSchema, read: Read) {
  const field = fieldFor(schema, read.base, read.path);
  if (
    !field ||
    !operators.includes(read.op) ||
    !Number.isInteger(read.limit) ||
    read.limit < 1 ||
    read.limit > MAX_INVESTIGATION_LIMIT ||
    read.columns.some((c) => !fieldFor(schema, read.base, c)) ||
    read.order.some((o) => !/^\w+(\.\w+)* (asc|desc)$/i.test(o) || !fieldFor(schema, read.base, o.split(' ')[0]!))
  ) {
    return undefined;
  }
  return field;
}

function isNumericType(typeName: string): boolean {
  return /^(tinyint|smallint|bigint|int(eger)?|real|float|double|numeric|decimal|number)/i.test(typeName);
}

function validateScalarForField(raw: string, numeric: boolean): boolean {
  if (!raw.trim() || raw.includes('\0') || /[\r\n]/.test(raw)) return false;
  if (numeric && (!/^-?\d+(\.\d+)?$/.test(raw) || !Number.isFinite(+raw))) return false;
  return true;
}

export function bind(schema: DatabaseSchema, read: Read, input: string) {
  const field = validateReadShape(schema, read);
  if (!field) return;
  if (!validateScalarForField(input, isNumericType(field.type))) return;
  const q = statement(read, quoteValue(input));
  const parsed = textToView(schema, q);
  if (parsed.errors.length || parsed.view?.base !== read.base) return;
  return q;
}

/**
 * Bind a chained step against one or more values extracted from a prior step's rows.
 * Uses `= value` for a single match or `in (v1, v2, ...)` when multiple unique values
 * match an equality step (capped at 20 distinct values).
 */
export function bindValues(schema: DatabaseSchema, read: Read, values: readonly unknown[]): string | undefined {
  const field = validateReadShape(schema, read);
  if (!field) return;
  const numeric = isNumericType(field.type);
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const val of values) {
    if (val === null || val === undefined || typeof val === 'object') continue;
    const text = String(val);
    if (!validateScalarForField(text, numeric)) continue;
    if (!seen.has(text)) {
      seen.add(text);
      unique.push(text);
      if (unique.length >= MAX_INVESTIGATION_LIMIT) break;
    }
  }
  if (!unique.length) return undefined;
  const q =
    unique.length === 1 || read.op !== '='
      ? statement(read, quoteValue(unique[0]!))
      : statement(read, `(${unique.map((v) => quoteValue(v)).join(', ')})`, 'in');
  const parsed = textToView(schema, q);
  if (parsed.errors.length || parsed.view?.base !== read.base) return undefined;
  return q;
}

/** Extract column values from a prior step's rows (supporting exact or case-insensitive column lookup). */
export function extractStepValues(rows: readonly Record<string, unknown>[], column: string): unknown[] {
  const lower = column.toLowerCase();
  const out: unknown[] = [];
  for (const row of rows) {
    if (Object.prototype.hasOwnProperty.call(row, column)) {
      out.push(row[column]);
    } else {
      const key = Object.keys(row).find((k) => k.toLowerCase() === lower);
      if (key !== undefined) out.push(row[key]);
    }
  }
  return out;
}

/** Parse and validate `"investigations"` from `tablewalk.json`. */
export function parseInvestigationsConfig(raw: unknown, where: string): Investigation[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new Error(`${where}: "investigations" must be an array of investigation objects.`);
  }
  const out: Investigation[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    const label = `${where} investigations[${i}]`;
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`${label}: expected an object with "name" and "steps".`);
    }
    const rec = item as Record<string, unknown>;
    if (typeof rec.name !== 'string' || !rec.name.trim()) {
      throw new Error(`${label}: "name" must be a non-empty string.`);
    }
    const parameter = typeof rec.parameter === 'string' && rec.parameter.trim() ? rec.parameter.trim() : 'input';
    if (!identPattern.test(parameter)) {
      throw new Error(`${label}: "parameter" ("${parameter}") must be an identifier (letters, digits, underscores).`);
    }
    if (rec.description !== undefined && typeof rec.description !== 'string') {
      throw new Error(`${label}: "description" must be a string.`);
    }
    if (rec.connection !== undefined && (typeof rec.connection !== 'string' || !rec.connection.trim())) {
      throw new Error(`${label}: "connection" must be a non-empty string when given.`);
    }
    const rawSteps = rec.steps ?? rec.reads;
    if (!Array.isArray(rawSteps) || rawSteps.length === 0 || rawSteps.length > MAX_INVESTIGATION_STEPS) {
      throw new Error(`${label}: "steps" must be an array of 1 to ${MAX_INVESTIGATION_STEPS} read steps.`);
    }
    const reads: Read[] = [];
    for (let s = 0; s < rawSteps.length; s++) {
      const stepObj = rawSteps[s];
      const stepLabel = `${label}.steps[${s}]`;
      if (!stepObj || typeof stepObj !== 'object' || Array.isArray(stepObj)) {
        throw new Error(`${stepLabel}: expected an object with "base" and "path".`);
      }
      const sr = stepObj as Record<string, unknown>;
      const base = typeof sr.base === 'string' ? sr.base.trim() : typeof sr.table === 'string' ? sr.table.trim() : '';
      const path = typeof sr.path === 'string' ? sr.path.trim() : typeof sr.column === 'string' ? sr.column.trim() : '';
      if (!base || !pathPattern.test(base)) {
        throw new Error(`${stepLabel}: "base" must be a valid table identifier.`);
      }
      if (!path || !pathPattern.test(path)) {
        throw new Error(`${stepLabel}: "path" must be a valid column or dot-path.`);
      }
      const op = typeof sr.op === 'string' && sr.op.trim() ? sr.op.trim() : '=';
      if (!operators.includes(op)) {
        throw new Error(`${stepLabel}: unsupported operator "${op}". Use one of: ${operators.join(', ')}.`);
      }
      const rawCols = sr.columns ?? sr.show;
      let columns: string[] = [];
      if (rawCols !== undefined) {
        if (!Array.isArray(rawCols) || rawCols.some((c) => typeof c !== 'string' || !pathPattern.test(c.trim()))) {
          throw new Error(`${stepLabel}: "columns" must be an array of valid column paths.`);
        }
        columns = rawCols.map((c) => (c as string).trim());
      }
      const rawOrder = sr.order ?? sr.sort;
      let order: string[] = [];
      if (rawOrder !== undefined) {
        const list = Array.isArray(rawOrder) ? rawOrder : typeof rawOrder === 'string' ? [rawOrder] : null;
        if (!list || list.some((o) => typeof o !== 'string' || !/^[a-z_]\w*(\.[a-z_]\w*)* (asc|desc)$/i.test(o.trim()))) {
          throw new Error(`${stepLabel}: "order" entries must look like "column asc" or "column desc".`);
        }
        order = list.map((o) => (o as string).trim());
      }
      const rawLimit = sr.limit;
      const limit = rawLimit === undefined ? 20 : Number(rawLimit);
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_INVESTIGATION_LIMIT) {
        throw new Error(`${stepLabel}: "limit" must be an integer from 1 to ${MAX_INVESTIGATION_LIMIT}.`);
      }
      let fromStep: StepSource | undefined;
      if (sr.fromStep !== undefined) {
        if (!sr.fromStep || typeof sr.fromStep !== 'object' || Array.isArray(sr.fromStep)) {
          throw new Error(`${stepLabel}: "fromStep" must be { "step": <index>, "column": "<name>" }.`);
        }
        const fs = sr.fromStep as Record<string, unknown>;
        const refIdx = Number(fs.step);
        const refCol = typeof fs.column === 'string' ? fs.column.trim() : '';
        if (!Number.isInteger(refIdx) || refIdx < 0 || refIdx >= s) {
          throw new Error(`${stepLabel}: "fromStep.step" must reference an earlier step (0 to ${Math.max(0, s - 1)}).`);
        }
        if (!refCol || !identPattern.test(refCol)) {
          throw new Error(`${stepLabel}: "fromStep.column" must be a valid column name.`);
        }
        fromStep = { step: refIdx, column: refCol };
      }
      reads.push({ base, path, op, columns, order, limit, ...(fromStep ? { fromStep } : {}) });
    }
    out.push({
      name: rec.name.trim(),
      parameter,
      reads,
      ...(typeof rec.description === 'string' && rec.description.trim() ? { description: rec.description.trim() } : {}),
      ...(typeof rec.connection === 'string' && rec.connection.trim() ? { connection: rec.connection.trim() } : {}),
      source: 'config',
    });
  }
  return out;
}

/** Filter committed investigations to those scoped to a connection (or unscoped). */
export function investigationsFor(
  all: readonly Investigation[] | undefined,
  connectionId: string,
  connectionName?: string,
): Investigation[] {
  if (!all?.length) return [];
  return all.filter(
    (inv) => !inv.connection || inv.connection === connectionId || (connectionName !== undefined && inv.connection === connectionName),
  );
}

/** Format an investigation as a ready-to-paste `tablewalk.json` snippet. */
export function formatInvestigationConfigSnippet(inv: Investigation): string {
  const entry = {
    name: inv.name || 'My investigation',
    parameter: inv.parameter || 'input',
    ...(inv.description ? { description: inv.description } : {}),
    steps: inv.reads.map((r) => ({
      base: r.base,
      path: r.path,
      ...(r.op !== '=' ? { op: r.op } : {}),
      ...(r.columns.length ? { columns: r.columns } : {}),
      ...(r.order.length ? { order: r.order } : {}),
      ...(r.limit !== 20 ? { limit: r.limit } : {}),
      ...(r.fromStep ? { fromStep: r.fromStep } : {}),
    })),
  };
  return JSON.stringify({ investigations: [entry] }, null, 2);
}
