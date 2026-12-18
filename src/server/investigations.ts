/**
 * Server-side execution of committed investigations (`"investigations"` in `tablewalk.json`).
 *
 * Every step compiles through `bind` / `bindValues` against the opened schema
 * and runs via MCP `query` (`runTool`), so row policies (`rows: false`),
 * redaction, hidden columns, blocklists, row egress caps, statement timeouts,
 * virtual relations, and audit logs are enforced uniformly across CLI and MCP.
 */
import type { Registry } from '@mistriwork/engine/host';
import { bind, bindValues, extractStepValues, investigationsFor, type Investigation } from '../shared/investigations.js';
import { runTool } from './mcp.js';
import { shelfOf } from './mcp/shelf.js';
import { openFor, ToolError } from './mcp/toolkit.js';

export interface InvestigationStepResult {
  step: number;
  table: string;
  q: string;
  columns: string[];
  rows: Record<string, unknown>[];
  total?: number;
  capped?: boolean;
  link?: string;
  skipped?: string;
  chainedFrom?: { step: number; column: string; values: number };
}

export interface InvestigationRunResult {
  name: string;
  connection: string;
  parameter: string;
  input: string;
  description?: string;
  steps: InvestigationStepResult[];
}

export function resolveInvestigation(
  all: readonly Investigation[] | undefined,
  connectionId: string,
  connectionName: string | undefined,
  wanted: string,
): Investigation {
  const mine = investigationsFor(all, connectionId, connectionName);
  const needle = wanted.trim().toLowerCase();
  const found = mine.find((inv) => inv.name.toLowerCase() === needle);
  if (!found) {
    const known = mine.map((inv) => inv.name);
    throw new ToolError(
      'not_found',
      known.length
        ? `No configured investigation "${wanted}" on "${connectionId}". Known investigations: ${known.join(', ')}.`
        : `No configured investigation "${wanted}" on "${connectionId}" — its tablewalk.json defines no investigations.`,
    );
  }
  return found;
}

export async function runInvestigation(
  registry: Registry,
  options: {
    name: string;
    input: string;
    connection?: string;
    env?: string;
  },
): Promise<InvestigationRunResult> {
  const { id, schema } = await openFor(registry, options.connection, options.env ? { env: options.env } : undefined);
  const conn = registry.list().find((c) => c.id === id);
  if (conn?.rows === false) {
    throw new ToolError('forbidden', `"${conn.name}" is shape-only ("rows": false) and cannot run row investigations.`);
  }
  const inv = resolveInvestigation(shelfOf(registry).investigations, id, conn?.name, options.name);
  const steps: InvestigationStepResult[] = [];

  for (let i = 0; i < inv.reads.length; i++) {
    const read = inv.reads[i]!;
    let q: string | undefined;
    let chainedFrom: { step: number; column: string; values: number } | undefined;

    if (read.fromStep) {
      const prior = steps[read.fromStep.step];
      const extracted = prior ? extractStepValues(prior.rows, read.fromStep.column) : [];
      const nonNull = extracted.filter((v) => v !== null && v !== undefined && typeof v !== 'object');
      if (!nonNull.length) {
        steps.push({
          step: i + 1,
          table: read.base,
          q: '',
          columns: [],
          rows: [],
          skipped: `No values for "${read.fromStep.column}" from step ${read.fromStep.step + 1}.`,
          chainedFrom: { step: read.fromStep.step + 1, column: read.fromStep.column, values: 0 },
        });
        continue;
      }
      q = bindValues(schema, read, nonNull);
      chainedFrom = { step: read.fromStep.step + 1, column: read.fromStep.column, values: nonNull.length };
      if (!q) {
        steps.push({
          step: i + 1,
          table: read.base,
          q: '',
          columns: [],
          rows: [],
          skipped: `Step ${i + 1} (${read.base}.${read.path}) could not bind values from step ${read.fromStep.step + 1}.${read.fromStep.column}.`,
          chainedFrom,
        });
        continue;
      }
    } else {
      q = bind(schema, read, options.input);
      if (!q) {
        throw new ToolError(
          'invalid_argument',
          `Step ${i + 1} of investigation "${inv.name}" (${read.base}.${read.path}) rejected input ${JSON.stringify(options.input)} for the active schema.`,
        );
      }
    }

    const res = await runTool(registry, 'query', { connection: id, q, limit: read.limit });
    if (res.isError) {
      const text = res.content?.map((c) => ('text' in c ? c.text : '')).join(' ') || 'Query failed.';
      throw new ToolError('invalid_argument', `Step ${i + 1} (${read.base}) failed: ${text}`);
    }
    const sc = (res.structuredContent ?? {}) as {
      columns?: string[];
      rows?: Record<string, unknown>[];
      total?: number;
      cappedTotal?: boolean;
      link?: string;
    };
    steps.push({
      step: i + 1,
      table: read.base,
      q,
      columns: Array.isArray(sc.columns) ? sc.columns : [],
      rows: Array.isArray(sc.rows) ? sc.rows : [],
      ...(typeof sc.total === 'number' ? { total: sc.total } : {}),
      ...(sc.cappedTotal ? { capped: true } : {}),
      ...(typeof sc.link === 'string' ? { link: sc.link } : {}),
      ...(chainedFrom ? { chainedFrom } : {}),
    });
  }

  return {
    name: inv.name,
    connection: id,
    parameter: inv.parameter,
    input: options.input,
    ...(inv.description ? { description: inv.description } : {}),
    steps,
  };
}

export function formatInvestigationMarkdown(result: InvestigationRunResult): string {
  const lines: string[] = [
    `# Investigation: ${result.name}`,
    '',
    `Connection: \`${result.connection}\` · \`${result.parameter}\` = \`${result.input}\``,
  ];
  if (result.description) lines.push('', result.description);
  for (const step of result.steps) {
    lines.push('', `## Step ${step.step}: \`${step.table}\``);
    if (step.chainedFrom) {
      lines.push(`Chained from step ${step.chainedFrom.step} (\`${step.chainedFrom.column}\`, ${step.chainedFrom.values} value(s)).`);
    }
    if (step.skipped) {
      lines.push(`_Skipped: ${step.skipped}_`);
      continue;
    }
    lines.push(`Query: \`${step.q}\``);
    if (!step.rows.length) {
      lines.push('_0 rows._');
      continue;
    }
    const cols = step.columns.length ? step.columns : Object.keys(step.rows[0]!);
    lines.push('', `| ${cols.join(' | ')} |`, `| ${cols.map(() => '---').join(' | ')} |`);
    for (const row of step.rows) {
      lines.push(
        `| ${cols
          .map((c) => {
            const v = row[c];
            if (v === null || v === undefined) return '';
            const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
            return s.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
          })
          .join(' | ')} |`,
      );
    }
  }
  return lines.join('\n');
}
