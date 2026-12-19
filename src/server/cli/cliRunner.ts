/**
 * Startup target selection and fast one-shot / NDJSON batch CLI execution
 * (`--query`, `--call`, `--sql-file`, `--batch`).
 */
import { readFile } from 'node:fs/promises';
import { Registry, looksLikeBreakdown, type ViewDef } from '@mistriwork/engine/host';
import type { SavedQuery } from '@mistriwork/engine/shared/sqlsaved.js';
import type { PageDef } from '@mistriwork/engine/shared/page.js';
import type { Investigation } from '../../shared/investigations.js';
import { resolveConnectionEntry } from '../mcp/toolkit.js';
import { bindShelf, runTool } from '../mcp.js';

const MAX_PIPED_CONFIG_BYTES = 8 * 1024 * 1024;

/**
 * Select the startup active connection from `--connection`, `--env`, or config
 * `"active"` / `"defaultConnection"`, optionally isolating the registry to only
 * that connection (`only: true`).
 */
export async function applyStartupTargetSelection(
  registry: Registry,
  options: { connection?: string; env?: string; configActive?: string; only?: boolean },
): Promise<void> {
  const asked = options.connection?.trim() || options.configActive?.trim() || '';
  const env = options.env?.trim() || '';
  if (!asked && !env) return;

  const chosen = resolveConnectionEntry(registry, asked || undefined, { env: env || undefined });
  registry.setActive(chosen.id);

  if (options.only) {
    for (const conn of registry.list()) {
      if (conn.id !== chosen.id) {
        await registry.remove(conn.id);
      }
    }
  }
}

/**
 * Execute a fast one-shot `--query <q>` or `--call <tool> [--args '<json>']`
 * against `registry`, format to stdout (`json` | `ndjson` | `tsv` | `md`), and
 * close all connections.
 */
function coerceCliParamValue(raw: string): string | number | boolean | null {
  const trimmed = raw.trim();
  if (/^null$/i.test(trimmed)) return null;
  if (/^true$/i.test(trimmed)) return true;
  if (/^false$/i.test(trimmed)) return false;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) {
    const n = Number(trimmed);
    if (Number.isFinite(n) && Math.abs(n) <= Number.MAX_SAFE_INTEGER) return n;
  }
  return raw;
}

function parseCliParams(entries: readonly string[] | undefined): Record<string, string | number | boolean | null> {
  const out: Record<string, string | number | boolean | null> = {};
  if (!entries?.length) return out;
  for (const entry of entries) {
    const eq = entry.indexOf('=');
    if (eq <= 0) {
      throw new Error(`--param expects key=value (got "${entry}").`);
    }
    const key = entry.slice(0, eq).trim().replace(/^:/, '');
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new Error(`--param has invalid parameter name "${key}".`);
    }
    out[key] = coerceCliParamValue(entry.slice(eq + 1));
  }
  return out;
}

function inferExportOptions(outPath: string): { format: 'csv' | 'ndjson' | 'json' | 'xlsx'; compress?: 'gzip' } {
  const lower = outPath.toLowerCase();
  if (lower.endsWith('.xlsx')) return { format: 'xlsx' };
  const compress = lower.endsWith('.gz') ? ('gzip' as const) : undefined;
  const stem = compress ? lower.slice(0, -3) : lower;
  if (stem.endsWith('.ndjson') || stem.endsWith('.jsonl')) return { format: 'ndjson', ...(compress ? { compress } : {}) };
  if (stem.endsWith('.json')) return { format: 'json', ...(compress ? { compress } : {}) };
  return { format: 'csv', ...(compress ? { compress } : {}) };
}

export async function runCliOneShot(
  registry: Registry,
  shelf: { views?: ViewDef[]; queries: SavedQuery[]; pages: PageDef[]; investigations?: Investigation[] },
  options: {
    query?: string;
    call?: string;
    sqlFile?: string;
    investigation?: string;
    params?: string[];
    out?: string;
    args?: string;
    connection?: string;
    env?: string;
    allEnvs?: boolean;
    format?: string;
  },
): Promise<void> {
  bindShelf(registry, shelf);
  try {
    const { formatCliOutput, parseCliOutputFormat } = await import('./outputFormat.js');
    let outFormat;
    try {
      outFormat = parseCliOutputFormat(options.format);
    } catch (err) {
      console.error(`tablewalk: ${(err as Error).message}`);
      process.exitCode = 2;
      return;
    }

    if (options.investigation !== undefined) {
      const rawParam = options.params?.[0];
      if (!rawParam) {
        console.error('tablewalk: --investigation requires --param <value> (or --param name=value).');
        process.exitCode = 2;
        return;
      }
      const eq = rawParam.indexOf('=');
      const inputVal = eq > 0 ? rawParam.slice(eq + 1) : rawParam;
      const { formatInvestigationMarkdown, runInvestigation } = await import('../investigations.js');
      try {
        const result = await runInvestigation(registry, {
          name: options.investigation,
          input: inputVal,
          connection: options.connection,
          env: options.env,
        });
        if (outFormat === 'md') {
          process.stdout.write(`${formatInvestigationMarkdown(result)}\n`);
        } else if (outFormat === 'ndjson') {
          for (const step of result.steps) {
            process.stdout.write(`${JSON.stringify(step)}\n`);
          }
        } else if (outFormat === 'tsv') {
          const lines: string[] = [];
          for (const step of result.steps) {
            lines.push(`# Step ${step.step}: ${step.table}${step.skipped ? ` (${step.skipped})` : ''}`);
            if (step.columns.length) lines.push(step.columns.join('\t'));
            for (const row of step.rows) {
              lines.push(step.columns.map((c) => (row[c] === null || row[c] === undefined ? '' : String(row[c]))).join('\t'));
            }
          }
          process.stdout.write(`${lines.join('\n')}\n`);
        } else {
          process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        }
      } catch (err) {
        console.error(`tablewalk: ${(err as Error).message}`);
        process.exitCode = 1;
      }
      return;
    }

    let toolName: string;
    let toolArgs: Record<string, unknown> = {};

    if (options.args?.trim()) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(options.args);
      } catch (err) {
        console.error(`tablewalk: --args is not valid JSON: ${(err as Error).message}`);
        process.exitCode = 2;
        return;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        console.error('tablewalk: --args must be a JSON object.');
        process.exitCode = 2;
        return;
      }
      toolArgs = { ...(parsed as Record<string, unknown>) };
    }

    if (options.params?.length) {
      let cliParams: Record<string, string | number | boolean | null>;
      try {
        cliParams = parseCliParams(options.params);
      } catch (err) {
        console.error(`tablewalk: ${(err as Error).message}`);
        process.exitCode = 2;
        return;
      }
      const prevParams =
        toolArgs.params && typeof toolArgs.params === 'object' && !Array.isArray(toolArgs.params)
          ? (toolArgs.params as Record<string, unknown>)
          : {};
      toolArgs.params = { ...prevParams, ...cliParams };
    }

    const outPath = options.out?.trim();
    const outHints = outPath ? inferExportOptions(outPath) : undefined;

    if (options.sqlFile !== undefined) {
      const spec = options.sqlFile.trim();
      if (!spec) {
        console.error('tablewalk: --sql-file requires a file path or saved workspace query name.');
        process.exitCode = 2;
        return;
      }
      const { existsSync, readFileSync, statSync } = await import('node:fs');
      const { resolve } = await import('node:path');
      const diskPath = resolve(spec);
      const isDiskFile = existsSync(diskPath) && statSync(diskPath).isFile();
      if (outPath) {
        toolName = 'export';
        if (isDiskFile) toolArgs.sql = readFileSync(diskPath, 'utf8');
        else toolArgs.saved = spec;
        if (toolArgs.format === undefined) toolArgs.format = outHints!.format;
        if (toolArgs.compress === undefined && outHints!.compress) toolArgs.compress = outHints!.compress;
      } else {
        toolName = 'sql';
        if (isDiskFile) toolArgs.statement = readFileSync(diskPath, 'utf8');
        else toolArgs.saved = spec;
      }
    } else if (options.query !== undefined) {
      const q = options.query.trim();
      if (!q) {
        console.error('tablewalk: --query requires a non-empty query string.');
        process.exitCode = 2;
        return;
      }
      if (outPath) {
        toolName = 'export';
        toolArgs.query = q;
        if (toolArgs.format === undefined) toolArgs.format = outHints!.format;
        if (toolArgs.compress === undefined && outHints!.compress) toolArgs.compress = outHints!.compress;
      } else {
        toolName = looksLikeBreakdown(q) ? 'breakdown' : 'query';
        toolArgs.q = q;
      }
    } else {
      toolName = (options.call ?? '').trim();
      if (!toolName) {
        console.error('tablewalk: --call requires a tool name (for example schema_summary, tables, query, record).');
        process.exitCode = 2;
        return;
      }
      if (outPath && toolName === 'export') {
        if (toolArgs.format === undefined) toolArgs.format = outHints!.format;
        if (toolArgs.compress === undefined && outHints!.compress) toolArgs.compress = outHints!.compress;
      }
    }

    if (options.connection && toolArgs.connection === undefined) toolArgs.connection = options.connection;
    if (options.allEnvs && toolArgs.envs === undefined && toolArgs.env === undefined) {
      toolArgs.envs = 'all';
    } else if (options.env && toolArgs.env === undefined && toolArgs.envs === undefined) {
      toolArgs.env = options.env;
    }

    const answer = await runTool(registry, toolName, toolArgs);
    if (answer.isError) {
      console.error(`tablewalk: ${answer.content[0]?.text ?? 'Tool call failed.'}`);
      process.exitCode = 1;
      return;
    }
    const payload = { ...(answer.structuredContent ?? { text: answer.content[0]?.text ?? '' }) };
    if (outPath && toolName === 'export' && typeof payload.path === 'string') {
      const { copyFileSync, mkdirSync, unlinkSync } = await import('node:fs');
      const { dirname, resolve } = await import('node:path');
      const dest = resolve(outPath);
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(payload.path, dest);
      try {
        unlinkSync(payload.path);
      } catch {
        /* Best-effort cleanup of temp export file. */
      }
      payload.path = dest;
    }
    process.stdout.write(formatCliOutput(toolName, payload, outFormat));
  } finally {
    await registry.closeAll().catch(() => {});
    await registry.closeServices().catch(() => {});
  }
}

async function readStreamUtf8(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    total += buf.length;
    if (total > MAX_PIPED_CONFIG_BYTES) {
      throw new Error(`Batch input exceeds ${MAX_PIPED_CONFIG_BYTES} bytes.`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Execute newline-delimited queries, breakdowns, or JSON tool calls (`--batch <path|->`)
 * over a single connection session, streaming NDJSON lines (or formatted output) to stdout
 * and closing all connections when finished.
 */
export async function runCliBatch(
  registry: Registry,
  shelf: { views?: ViewDef[]; queries: SavedQuery[]; pages: PageDef[] },
  options: {
    batch: string;
    connection?: string;
    env?: string;
    allEnvs?: boolean;
    format?: string;
    inputStream?: NodeJS.ReadableStream;
  },
): Promise<void> {
  bindShelf(registry, shelf);
  try {
    const { formatCliOutput, parseCliOutputFormat } = await import('./outputFormat.js');
    let outFormat;
    try {
      outFormat = options.format === undefined ? 'ndjson' : parseCliOutputFormat(options.format);
    } catch (err) {
      console.error(`tablewalk: ${(err as Error).message}`);
      process.exitCode = 2;
      return;
    }

    let rawText: string;
    try {
      rawText =
        options.batch === '-' || options.batch === '/dev/stdin'
          ? await readStreamUtf8(options.inputStream ?? process.stdin)
          : await readFile(options.batch, 'utf8');
    } catch (err) {
      console.error(`tablewalk: could not read --batch ${options.batch}: ${(err as Error).message}`);
      process.exitCode = 1;
      return;
    }

    const lines = rawText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith('#') && !l.startsWith('//'));

    if (!lines.length) {
      console.error('tablewalk: --batch input contains no queries or tool calls.');
      process.exitCode = 2;
      return;
    }

    const jsonCollector: Array<Record<string, unknown>> = [];
    const emitBatchEnvelope = (env: Record<string, unknown>, toolName?: string) => {
      if (outFormat === 'json') {
        jsonCollector.push(env);
        return;
      }
      if (outFormat === 'ndjson') {
        process.stdout.write(`${JSON.stringify(env)}\n`);
        return;
      }
      /* Human/LLM compact `--format tsv` or `--format md` across batch items. */
      const headerLabel = env.id !== undefined ? `[${String(env.id)}] ${toolName ?? ''}`.trim() : `#${String(env.index)}`;
      if (env.ok === false) {
        if (outFormat === 'md') {
          process.stdout.write(`### ${headerLabel}\n\n_Error (${String(env.code ?? 'error')}): ${String(env.error ?? '')}_\n\n`);
        } else {
          process.stdout.write(`# ${headerLabel}\tERROR\t${String(env.code ?? 'error')}\t${String(env.error ?? '')}\n`);
        }
        return;
      }
      const res = (env.result as Record<string, unknown>) ?? {};
      const formatted = formatCliOutput(toolName ?? '', res, outFormat);
      if (outFormat === 'md') {
        process.stdout.write(`### ${headerLabel}\n\n${formatted}\n`);
      } else {
        process.stdout.write(`# ${headerLabel}\n${formatted}`);
      }
    };

    let anyFailed = false;
    for (const [index, line] of lines.entries()) {
      let toolName = '';
      let toolArgs: Record<string, unknown> = {};
      let callId: unknown;

      if (line.startsWith('{')) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch (err) {
          anyFailed = true;
          emitBatchEnvelope({
            index,
            ok: false,
            code: 'invalid_argument',
            error: `Invalid JSON on line ${index + 1}: ${(err as Error).message}`,
          });
          continue;
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          anyFailed = true;
          emitBatchEnvelope({
            index,
            ok: false,
            code: 'invalid_argument',
            error: `Line ${index + 1} must be a JSON object or query string.`,
          });
          continue;
        }
        const rec = parsed as Record<string, unknown>;
        callId = rec.id;
        const rawArgs = rec.args ?? rec.arguments;
        if (rawArgs !== undefined) {
          if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
            anyFailed = true;
            emitBatchEnvelope({
              index,
              ...(callId !== undefined ? { id: callId } : {}),
              ok: false,
              code: 'invalid_argument',
              error: '"args" must be a JSON object.',
            });
            continue;
          }
          toolArgs = { ...(rawArgs as Record<string, unknown>) };
        }
        const namedTool =
          typeof rec.tool === 'string' ? rec.tool : typeof rec.call === 'string' ? rec.call : typeof rec.name === 'string' ? rec.name : '';
        const queryShorthand = typeof rec.query === 'string' ? rec.query : typeof rec.q === 'string' ? rec.q : '';
        if (namedTool.trim()) {
          toolName = namedTool.trim();
        } else if (queryShorthand.trim()) {
          const q = queryShorthand.trim();
          toolName = looksLikeBreakdown(q) ? 'breakdown' : 'query';
          toolArgs.q = q;
          if (rec.limit !== undefined && toolArgs.limit === undefined) toolArgs.limit = rec.limit;
          if (rec.offset !== undefined && toolArgs.offset === undefined) toolArgs.offset = rec.offset;
        } else {
          anyFailed = true;
          emitBatchEnvelope({
            index,
            ...(callId !== undefined ? { id: callId } : {}),
            ok: false,
            code: 'invalid_argument',
            error: 'Batch JSON object must specify "tool" (or "call") or "query".',
          });
          continue;
        }
        if (typeof rec.connection === 'string' && toolArgs.connection === undefined) toolArgs.connection = rec.connection;
        if (typeof rec.env === 'string' && toolArgs.env === undefined) toolArgs.env = rec.env;
        if (rec.envs !== undefined && toolArgs.envs === undefined) toolArgs.envs = rec.envs;
      } else {
        toolName = looksLikeBreakdown(line) ? 'breakdown' : 'query';
        toolArgs = { q: line };
      }

      if (options.connection && toolArgs.connection === undefined) toolArgs.connection = options.connection;
      if (options.allEnvs && toolArgs.envs === undefined && toolArgs.env === undefined) {
        toolArgs.envs = 'all';
      } else if (options.env && toolArgs.env === undefined && toolArgs.envs === undefined) {
        toolArgs.env = options.env;
      }

      const answer = await runTool(registry, toolName, toolArgs);
      if (answer.isError) {
        anyFailed = true;
        emitBatchEnvelope(
          {
            index,
            ...(callId !== undefined ? { id: callId } : {}),
            ok: false,
            tool: toolName,
            code: answer._meta?.['tablewalk/code'] ?? 'internal',
            error: answer.content[0]?.text ?? 'Tool call failed.',
          },
          toolName,
        );
      } else {
        emitBatchEnvelope(
          {
            index,
            ...(callId !== undefined ? { id: callId } : {}),
            ok: true,
            tool: toolName,
            result: answer.structuredContent ?? { text: answer.content[0]?.text ?? '' },
          },
          toolName,
        );
      }
    }

    if (outFormat === 'json') {
      process.stdout.write(`${JSON.stringify(jsonCollector, null, 2)}\n`);
    }

    if (anyFailed) process.exitCode = 1;
  } finally {
    await registry.closeAll().catch(() => {});
    await registry.closeServices().catch(() => {});
  }
}
