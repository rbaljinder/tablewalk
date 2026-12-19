/**
 * Vault & piped configuration input, extended disk config loading, and
 * re-exports for policy parsing, `PolicyRegistry`, and CLI one-shot/batch runners.
 *
 * Loaded on demand only when piped/vault input, blocklists, leases, environment
 * targeting flags, or one-shot `--query`/`--call` options are used, so plain
 * `--help`, `--mcp`, and `serve` keep their exact cold-start module budgets.
 */
import { readFile } from 'node:fs/promises';
import { PassThrough } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { Registry, redact, type ViewDef } from '@mistriwork/engine/host';
import { sqliteTargetFrom } from '@mistriwork/engine/server/configPaths.js';
import { product } from '@mistriwork/engine/server/product.js';
import { parseViewsConfig } from '@mistriwork/engine/shared/view.js';
import { parseQueriesConfig, type SavedQuery } from '@mistriwork/engine/shared/sqlsaved.js';
import { parsePagesConfig, type PageDef } from '@mistriwork/engine/shared/page.js';
import { parseLayoutsConfig } from '@mistriwork/engine/shared/recordview.js';
import { extractConnectionBlocklist, mergeBlocklists, parseBlocklist, type BlocklistRules } from '../blocklist.js';
import { parseFocusSpec, type FocusSpec } from '../focus.js';
import { parseRelationsConfig, type DeclaredRelationSpec } from '../../shared/relations.js';
import { parseInvestigationsConfig, type Investigation } from '../../shared/investigations.js';
import {
  getConnectionConfigExtras,
  getConnectionEnvMeta,
  getTopLevelConfigExtras,
  loadConfigEnvMeta,
  setConnectionConfigExtras,
  setConnectionEnvMeta,
  setTopLevelConfigExtras,
} from '../mcp/toolkit.js';
import {
  mergeLeaseSpecs,
  mergeRedactColumns,
  minDefined,
  normalizeCliOverrides,
  parseCredentialCommand,
  parseDotenvText,
  parseDurationSeconds,
  parseEnvAndCliPolicies,
  parseEnvironmentPolicies,
  parseEnvObject,
  parseLeaseSpec,
  parseMaxRows,
  parseRedactColumnsSpec,
  parseTimeoutMs,
  resolveEnvPolicyFromMap,
  validateHiddenShape,
  type CliPolicyOverrides,
  type EnvironmentPolicySpec,
  type LeaseSpec,
} from './policyParse.js';
import { PolicyRegistry, type PolicyRegistryOptions } from './policyRegistry.js';
import { applyStartupTargetSelection, runCliBatch, runCliOneShot } from './cliRunner.js';

export {
  PolicyRegistry,
  applyStartupTargetSelection,
  mergeLeaseSpecs,
  parseDotenvText,
  parseDurationSeconds,
  parseEnvironmentPolicies,
  parseLeaseSpec,
  parseMaxRows,
  parseTimeoutMs,
  runCliBatch,
  runCliOneShot,
  type CliPolicyOverrides,
  type EnvironmentPolicySpec,
  type LeaseSpec,
  type PolicyRegistryOptions,
};

const MAX_PIPED_CONFIG_BYTES = 8 * 1024 * 1024;

export interface LoadedVaultConfig {
  registry: Registry;
  namesApps?: boolean;
  views: ViewDef[];
  queries: SavedQuery[];
  pages: PageDef[];
  layouts: ReturnType<typeof parseLayoutsConfig>;
  investigations?: Investigation[];
  active?: string;
  only?: boolean;
  lazy?: boolean;
  lease?: LeaseSpec;
  remainingStdin?: NodeJS.ReadableStream;
}

/**
 * Scan `.env` text on a combined `--mcp --config -` stdin stream to find where
 * the `.env` header ends and the first MCP JSON-RPC line (`{...}`) begins.
 * Returns the character index of the split, or `-1` if no JSON-RPC line has
 * arrived yet.
 */
function findDotenvMcpBoundary(acc: string): { configEnd: number; restStart: number } | null {
  let pos = 0;
  while (pos < acc.length) {
    const nl = acc.indexOf('\n', pos);
    const lineEnd = nl < 0 ? acc.length : nl;
    const trimmed = acc.slice(pos, lineEnd).trim();
    if (trimmed === '---') {
      return { configEnd: pos, restStart: nl < 0 ? acc.length : nl + 1 };
    }
    if (trimmed.startsWith('{')) {
      return { configEnd: pos, restStart: pos };
    }
    if (nl < 0) break;
    pos = nl + 1;
  }
  return null;
}

/**
 * Read a piped config document from `stdin`.
 *
 * In non-MCP modes, reads until EOF.
 * In `--mcp` mode (`{ vault get; cat; } | tablewalk --mcp --config -`), scans
 * either the leading balanced JSON object/array OR the leading `.env` lines
 * (stopping before the first `{` JSON-RPC line or `---` delimiter) without
 * waiting for EOF, and returns a `PassThrough` stream carrying any remaining
 * bytes plus live `stdin` events for the MCP JSON-RPC protocol.
 */
async function readStdinConfig(mcpMode: boolean): Promise<{ text: string; remainingStdin?: NodeJS.ReadableStream }> {
  if (!mcpMode) {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of process.stdin) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      total += buf.length;
      if (total > MAX_PIPED_CONFIG_BYTES) {
        throw new Error(`Piped config on stdin exceeds ${MAX_PIPED_CONFIG_BYTES} bytes.`);
      }
      chunks.push(buf);
    }
    return { text: Buffer.concat(chunks).toString('utf8') };
  }

  return new Promise((resolvePromise, rejectPromise) => {
    const decoder = new StringDecoder('utf8');
    let acc = '';
    let bytes = 0;
    let startedAt = -1;
    let openChar = '';
    let closeChar = '';
    let depth = 0;
    let inString = false;
    let escaped = false;
    let scanIdx = 0;

    const cleanup = () => {
      process.stdin.removeListener('data', onData);
      process.stdin.removeListener('end', onEnd);
      process.stdin.removeListener('error', onError);
    };

    const onError = (err: Error) => {
      cleanup();
      rejectPromise(err);
    };

    const finishAt = (configEndExclusive: number, restStartIndex: number) => {
      cleanup();
      process.stdin.pause();
      const configText = acc.slice(0, configEndExclusive);
      let rest = acc.slice(restStartIndex);
      rest = rest.replace(/^[ \t\r]*\n?/, '');
      const pass = new PassThrough();
      if (rest.length > 0) pass.write(rest, 'utf8');
      process.stdin.on('data', (chunk) => pass.write(chunk));
      process.stdin.once('end', () => pass.end());
      process.stdin.once('error', (err) => pass.destroy(err));
      process.stdin.resume();
      resolvePromise({ text: configText, remainingStdin: pass });
    };

    const onEnd = () => {
      cleanup();
      const full = acc + decoder.end();
      if (startedAt === -2) {
        const boundary = findDotenvMcpBoundary(full);
        if (boundary) {
          const pass = new PassThrough();
          const rest = full.slice(boundary.restStart).replace(/^[ \t\r]*\n?/, '');
          if (rest.length > 0) pass.write(rest, 'utf8');
          pass.end();
          resolvePromise({ text: full.slice(0, boundary.configEnd), remainingStdin: pass });
          return;
        }
      }
      const pass = new PassThrough();
      pass.end();
      resolvePromise({ text: full, remainingStdin: pass });
    };

    const onData = (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buf.length;
      if (bytes > MAX_PIPED_CONFIG_BYTES) {
        cleanup();
        rejectPromise(new Error(`Piped config on stdin exceeds ${MAX_PIPED_CONFIG_BYTES} bytes.`));
        return;
      }
      acc += decoder.write(buf);
      for (; scanIdx < acc.length; scanIdx++) {
        const ch = acc[scanIdx];
        if (startedAt === -1) {
          if (/\s/.test(ch)) continue;
          if (ch === '{' || ch === '[') {
            startedAt = scanIdx;
            openChar = ch;
            closeChar = ch === '{' ? '}' : ']';
            depth = 1;
            continue;
          }
          startedAt = -2;
          break;
        }
        if (startedAt === -2) break;
        if (inString) {
          if (escaped) escaped = false;
          else if (ch === '\\') escaped = true;
          else if (ch === '"') inString = false;
          continue;
        }
        if (ch === '"') {
          inString = true;
        } else if (ch === openChar) {
          depth++;
        } else if (ch === closeChar) {
          depth--;
          if (depth === 0) {
            finishAt(scanIdx + 1, scanIdx + 1);
            return;
          }
        }
      }
      if (startedAt === -2) {
        const boundary = findDotenvMcpBoundary(acc);
        if (boundary) {
          finishAt(boundary.configEnd, boundary.restStart);
        }
      }
    };

    process.stdin.on('data', onData);
    process.stdin.once('end', onEnd);
    process.stdin.once('error', onError);
    process.stdin.resume();
  });
}

async function readRawVaultSource(
  configArg: string | undefined,
  mcpMode: boolean,
): Promise<{ text: string; where: string; remainingStdin?: NodeJS.ReadableStream }> {
  if (!configArg && process.env.TABLEWALK_CONFIG_JSON?.trim()) {
    return { text: process.env.TABLEWALK_CONFIG_JSON, where: 'TABLEWALK_CONFIG_JSON' };
  }
  if (configArg === '-' || configArg === '/dev/stdin') {
    const read = await readStdinConfig(mcpMode);
    return { text: read.text, where: 'stdin (--config -)', remainingStdin: read.remainingStdin };
  }
  if (configArg) {
    const text = await readFile(configArg, 'utf8');
    return { text, where: configArg };
  }
  const read = await readStdinConfig(false);
  return { text: read.text, where: 'stdin' };
}

/**
 * Load piped/FIFO/`TABLEWALK_CONFIG_JSON` config into a new `Registry` (using
 * `PolicyRegistry` whenever blocklists, redaction, row caps, environment-tier
 * policies, or leases apply), including in-memory secrets (`env` / `secrets` /
 * `dotenv`). Never writes secrets or config to disk.
 */
export async function loadPipedVaultConfig(
  configArg: string | undefined,
  mcpMode: boolean,
  cliOrLease?: string | CliPolicyOverrides,
  splitStdinStream?: boolean,
): Promise<LoadedVaultConfig> {
  const cli = normalizeCliOverrides(cliOrLease);
  const { text, where, remainingStdin } = await readRawVaultSource(configArg, splitStdinStream ?? mcpMode);
  const trimmed = text.trim();
  if (!trimmed) {
    throw new Error(`${where} is empty — expected a JSON config (or .env variables alongside --db).`);
  }

  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    /* Plain `.env` text piped on stdin alongside `--db <url>`. */
    const vars = parseDotenvText(trimmed);
    if (!Object.keys(vars).length) {
      throw new Error(`${where} is neither valid JSON nor KEY=VALUE environment lines.`);
    }
    const environment = Object.freeze({ ...process.env, ...vars });
    const envPol = parseEnvAndCliPolicies(environment, cli);
    const hasPolicy = Boolean(
      envPol.envBlocklist ||
      envPol.envLease ||
      envPol.forceRedact ||
      envPol.envRedactColumns ||
      envPol.envMaxRows !== undefined ||
      envPol.envTimeoutMs !== undefined ||
      envPol.cliFocus ||
      envPol.envCredentialCommand,
    );
    const registry = hasPolicy
      ? new PolicyRegistry({
          environment,
          defaultBlocklist: envPol.envBlocklist,
          sessionLease: envPol.envLease,
          forceRedact: envPol.forceRedact,
          defaultRedactColumns: envPol.envRedactColumns,
          defaultMaxRows: envPol.envMaxRows,
          defaultTimeoutMs: envPol.envTimeoutMs,
          cliFocus: envPol.cliFocus,
          defaultCredentialCommand: envPol.envCredentialCommand,
          mcpMode,
        })
      : new Registry({ environment });
    return { registry, views: [], queries: [], pages: [], layouts: [], lease: envPol.envLease, remainingStdin };
  }

  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(trimmed);
  } catch (err) {
    throw new Error(`${where} is not valid JSON: ${(err as Error).message}`);
  }

  const doc: Record<string, unknown> = Array.isArray(parsedRaw)
    ? { connections: parsedRaw }
    : parsedRaw && typeof parsedRaw === 'object'
      ? { ...(parsedRaw as Record<string, unknown>) }
      : (() => {
          throw new Error(`${where} must be a JSON object or array of connections.`);
        })();

  if (doc.apps !== undefined) {
    return { registry: new Registry(), namesApps: true, views: [], queries: [], pages: [], layouts: [], remainingStdin };
  }

  /* Single-connection shorthand: `{ "url": "postgres://...", "name": "billing", "env": "staging", ... }`. */
  if (doc.connections === undefined && typeof doc.url === 'string' && doc.url.trim()) {
    const singleEnvName = typeof doc.env === 'string' ? doc.env : typeof doc.environment === 'string' ? doc.environment : undefined;
    doc.connections = [
      {
        name: typeof doc.name === 'string' && doc.name.trim() ? doc.name.trim() : redact(doc.url.trim()),
        url: doc.url,
        ...(doc.schemas !== undefined ? { schemas: doc.schemas } : {}),
        ...(doc.writable !== undefined ? { writable: doc.writable } : {}),
        ...(doc.rows !== undefined ? { rows: doc.rows } : {}),
        ...(doc.hidden !== undefined ? { hidden: doc.hidden } : {}),
        ...(doc.pool !== undefined ? { pool: doc.pool } : {}),
        ...(doc.replicas !== undefined ? { replicas: doc.replicas } : {}),
        ...(doc.database !== undefined ? { database: doc.database } : doc.group !== undefined ? { group: doc.group } : {}),
        ...(singleEnvName !== undefined ? { env: singleEnvName } : {}),
        ...(doc.blocklist !== undefined ? { blocklist: doc.blocklist } : {}),
        ...(doc.blockedTables !== undefined ? { blockedTables: doc.blockedTables } : {}),
        ...(doc.blockedFields !== undefined ? { blockedFields: doc.blockedFields } : {}),
        ...(doc.blockedColumns !== undefined ? { blockedColumns: doc.blockedColumns } : {}),
        ...(doc.redact !== undefined ? { redact: doc.redact } : {}),
        ...(doc.redactColumns !== undefined ? { redactColumns: doc.redactColumns } : {}),
        ...(doc.redact_columns !== undefined ? { redact_columns: doc.redact_columns } : {}),
        ...(doc.maxRows !== undefined ? { maxRows: doc.maxRows } : {}),
        ...(doc.max_rows !== undefined ? { max_rows: doc.max_rows } : {}),
        ...(doc.timeoutMs !== undefined ? { timeoutMs: doc.timeoutMs } : {}),
        ...(doc.timeout_ms !== undefined ? { timeout_ms: doc.timeout_ms } : {}),
        ...(doc.focus !== undefined ? { focus: doc.focus } : {}),
        ...(doc.focusHops !== undefined ? { focusHops: doc.focusHops } : {}),
        ...(doc.focus_hops !== undefined ? { focus_hops: doc.focus_hops } : {}),
        ...(doc.credentialCommand !== undefined ? { credentialCommand: doc.credentialCommand } : {}),
        ...(doc.credential_command !== undefined ? { credential_command: doc.credential_command } : {}),
      },
    ];
    if (typeof doc.env === 'string') delete doc.env;
  }

  /* Build isolated in-memory environment from `dotenv` + `env` (when object) + `secrets` + `variables`. */
  const dotenvVars = typeof doc.dotenv === 'string' ? parseDotenvText(doc.dotenv) : {};
  const envVars = doc.env && typeof doc.env === 'object' && !Array.isArray(doc.env) ? parseEnvObject(doc.env, `${where} "env"`) : {};
  const secretVars = parseEnvObject(doc.secrets, `${where} "secrets"`);
  const extraVars = parseEnvObject(doc.variables, `${where} "variables"`);
  const environment =
    Object.keys(dotenvVars).length || Object.keys(envVars).length || Object.keys(secretVars).length || Object.keys(extraVars).length
      ? Object.freeze({
          ...process.env,
          ...dotenvVars,
          ...extraVars,
          ...envVars,
          ...secretVars,
        })
      : undefined;

  const envPol = parseEnvAndCliPolicies(environment ?? process.env, cli);
  const environmentPolicies = parseEnvironmentPolicies(doc.environments, where);
  const defaultBlocklist = mergeBlocklists(parseBlocklist(doc.blocklist, where), envPol.envBlocklist);
  const topLease = parseLeaseSpec(doc.lease, where);
  const sessionLease = mergeLeaseSpecs(topLease, envPol.envLease);
  if (doc.redact !== undefined && typeof doc.redact !== 'boolean') {
    throw new Error(`${where}: "redact" must be true or false.`);
  }
  const defaultRedact = typeof doc.redact === 'boolean' ? doc.redact : undefined;
  const defaultRedactColumns = mergeRedactColumns(
    parseRedactColumnsSpec(doc.redactColumns, `${where} "redactColumns"`),
    parseRedactColumnsSpec(doc.redact_columns, `${where} "redact_columns"`),
    envPol.envRedactColumns,
  );
  const defaultMaxRows = minDefined(parseMaxRows(doc.maxRows ?? doc.max_rows, `${where} "maxRows"`), envPol.envMaxRows);
  const defaultTimeoutMs = minDefined(parseTimeoutMs(doc.timeoutMs ?? doc.timeout_ms, `${where} "timeoutMs"`), envPol.envTimeoutMs);
  const defaultFocus = parseFocusSpec(doc.focus, doc.focusHops ?? doc.focus_hops, `${where} "focus"`);
  const defaultRelations = parseRelationsConfig(doc.relations, where);
  const defaultCredentialCommand =
    parseCredentialCommand(doc.credentialCommand ?? doc.credential_command, `${where} "credentialCommand"`) ?? envPol.envCredentialCommand;

  const rawConns = doc.connections;
  if (rawConns !== undefined && !Array.isArray(rawConns)) {
    throw new Error(`${where}: "connections" must be an array.`);
  }

  const parsedEntries: Array<{
    addArg: Parameters<Registry['add']>[0];
    database?: string;
    envName?: string;
    extras?: Record<string, unknown>;
    blocklist?: BlocklistRules;
    lease?: LeaseSpec;
    redactSpec?: { enabled: boolean; columns?: string[] };
    maxRows?: number;
    timeoutMs?: number;
    focus?: FocusSpec;
    relations?: DeclaredRelationSpec[];
    credentialCommand?: string;
  }> = [];

  const cwd = process.cwd();
  let anyConnPolicy = false;

  for (const [i, item] of (rawConns ?? []).entries()) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`${where}: connection ${i + 1} must be an object.`);
    }
    const c = item as Record<string, unknown>;
    if (typeof c.url !== 'string' || !c.url.trim()) {
      throw new Error(`${where}: connection ${i + 1} has no "url".`);
    }
    const name = typeof c.name === 'string' && c.name.trim() ? c.name.trim() : redact(c.url.trim());
    const connWhere = `${where}: connection "${name}"`;
    if (c.writable !== undefined && typeof c.writable !== 'boolean') {
      throw new Error(`${connWhere} has "writable": ${JSON.stringify(c.writable)}. It must be true or false.`);
    }
    if (c.rows !== undefined && typeof c.rows !== 'boolean') {
      throw new Error(`${connWhere} has "rows": ${JSON.stringify(c.rows)}. It must be true or false.`);
    }
    if (c.redact !== undefined && typeof c.redact !== 'boolean') {
      throw new Error(`${connWhere} has "redact": ${JSON.stringify(c.redact)}. It must be true or false.`);
    }
    const database = typeof c.database === 'string' ? c.database.trim() : typeof c.group === 'string' ? c.group.trim() : undefined;
    const envName = typeof c.env === 'string' ? c.env.trim() : typeof c.environment === 'string' ? c.environment.trim() : undefined;
    const matchedEnvPol = resolveEnvPolicyFromMap(environmentPolicies, { id: name, name, url: c.url, database, env: envName });

    const effectiveWritable = c.writable !== undefined ? c.writable === true : matchedEnvPol?.writable === true;
    const effectiveRows = c.rows !== undefined ? c.rows : matchedEnvPol?.rows;
    if (effectiveRows === false && effectiveWritable === true) {
      throw new Error(`${connWhere} is both "writable" and "rows": false. Drop one of them.`);
    }

    const hidden = c.hidden !== undefined ? validateHiddenShape(c.hidden, connWhere) : undefined;
    const connBlocklist = extractConnectionBlocklist(c, connWhere);
    const ownLease = parseLeaseSpec(c.lease, connWhere);
    const ownRedactCols = mergeRedactColumns(
      parseRedactColumnsSpec(c.redactColumns, `${connWhere} "redactColumns"`),
      parseRedactColumnsSpec(c.redact_columns, `${connWhere} "redact_columns"`),
    );
    const redactSpec =
      c.redact !== undefined || ownRedactCols !== undefined
        ? {
            enabled: c.redact !== undefined ? c.redact : Boolean(ownRedactCols?.length),
            ...(ownRedactCols ? { columns: ownRedactCols } : {}),
          }
        : undefined;
    const ownMaxRows = parseMaxRows(c.maxRows ?? c.max_rows, `${connWhere} "maxRows"`);
    const ownTimeoutMs = parseTimeoutMs(c.timeoutMs ?? c.timeout_ms, `${connWhere} "timeoutMs"`);
    const ownFocus = parseFocusSpec(c.focus, c.focusHops ?? c.focus_hops, `${connWhere} "focus"`);
    const ownRelations = parseRelationsConfig(c.relations, connWhere);
    const ownCredCmd = parseCredentialCommand(c.credentialCommand ?? c.credential_command, `${connWhere} "credentialCommand"`);
    if (
      connBlocklist ||
      ownLease ||
      redactSpec ||
      ownMaxRows !== undefined ||
      ownTimeoutMs !== undefined ||
      ownFocus ||
      ownRelations.length > 0 ||
      ownCredCmd
    ) {
      anyConnPolicy = true;
    }

    const rawPool = c.pool && typeof c.pool === 'object' && !Array.isArray(c.pool) ? { ...(c.pool as Record<string, number>) } : undefined;
    const isHttp = c.kind === 'http' && c.http && typeof c.http === 'object';
    const located = isHttp ? c.url : sqliteTargetFrom(c.url, cwd);

    const hasExtras =
      c.blocklist !== undefined ||
      c.blockedTables !== undefined ||
      c.blockedFields !== undefined ||
      c.blockedColumns !== undefined ||
      c.lease !== undefined ||
      c.redact !== undefined ||
      c.redactColumns !== undefined ||
      c.redact_columns !== undefined ||
      c.maxRows !== undefined ||
      c.max_rows !== undefined ||
      c.timeoutMs !== undefined ||
      c.timeout_ms !== undefined ||
      c.focus !== undefined ||
      c.focusHops !== undefined ||
      c.focus_hops !== undefined ||
      c.sqlDir !== undefined ||
      c.sql_dir !== undefined ||
      c.relations !== undefined;

    parsedEntries.push({
      addArg: {
        name,
        url: located,
        ...(located !== c.url ? { writtenUrl: c.url } : {}),
        ...(Array.isArray(c.schemas) ? { schemas: c.schemas.map(String) } : {}),
        writable: effectiveWritable,
        rows: effectiveRows === false ? false : undefined,
        ...(hidden ? { hidden } : {}),
        ...(rawPool ? { pool: rawPool } : {}),
        ...(Array.isArray(c.replicas) ? { replicas: c.replicas.map(String) } : {}),
        ...(typeof c.listen === 'string' ? { listen: c.listen } : {}),
        ...(c.migrations && typeof c.migrations === 'object' ? { migrations: c.migrations as { dir: string; table?: string } } : {}),
        source: 'config',
      },
      database,
      envName,
      extras: hasExtras
        ? {
            ...(c.blocklist !== undefined ? { blocklist: c.blocklist } : {}),
            ...(c.blockedTables !== undefined ? { blockedTables: c.blockedTables } : {}),
            ...(c.blockedFields !== undefined ? { blockedFields: c.blockedFields } : {}),
            ...(c.blockedColumns !== undefined ? { blockedColumns: c.blockedColumns } : {}),
            ...(c.lease !== undefined ? { lease: c.lease } : {}),
            ...(c.redact !== undefined ? { redact: c.redact } : {}),
            ...(c.redactColumns !== undefined ? { redactColumns: c.redactColumns } : {}),
            ...(c.redact_columns !== undefined ? { redact_columns: c.redact_columns } : {}),
            ...(c.maxRows !== undefined ? { maxRows: c.maxRows } : c.max_rows !== undefined ? { maxRows: c.max_rows } : {}),
            ...(c.timeoutMs !== undefined ? { timeoutMs: c.timeoutMs } : c.timeout_ms !== undefined ? { timeoutMs: c.timeout_ms } : {}),
            ...(c.focus !== undefined ? { focus: c.focus } : {}),
            ...(c.focusHops !== undefined ? { focusHops: c.focusHops } : c.focus_hops !== undefined ? { focusHops: c.focus_hops } : {}),
            ...(c.sqlDir !== undefined ? { sqlDir: c.sqlDir } : {}),
            ...(c.sql_dir !== undefined ? { sql_dir: c.sql_dir } : {}),
            ...(c.relations !== undefined ? { relations: c.relations } : {}),
          }
        : undefined,
      blocklist: connBlocklist,
      lease: ownLease,
      redactSpec,
      maxRows: ownMaxRows,
      timeoutMs: ownTimeoutMs,
      focus: ownFocus,
      ...(ownRelations.length ? { relations: ownRelations } : {}),
      credentialCommand: ownCredCmd,
    });
  }

  const usePolicyRegistry = Boolean(
    defaultBlocklist ||
    sessionLease ||
    environmentPolicies.size > 0 ||
    defaultRedact !== undefined ||
    envPol.forceRedact ||
    defaultRedactColumns ||
    defaultMaxRows !== undefined ||
    defaultTimeoutMs !== undefined ||
    defaultFocus ||
    envPol.cliFocus ||
    defaultRelations.length > 0 ||
    defaultCredentialCommand ||
    anyConnPolicy,
  );
  const registry: Registry = usePolicyRegistry
    ? new PolicyRegistry({
        environment,
        defaultBlocklist,
        sessionLease,
        environmentPolicies,
        defaultRedact,
        forceRedact: envPol.forceRedact,
        defaultRedactColumns,
        defaultMaxRows,
        defaultTimeoutMs,
        defaultFocus,
        cliFocus: envPol.cliFocus,
        defaultRelations,
        defaultCredentialCommand,
        mcpMode,
      })
    : new Registry(environment ? { environment } : {});

  if (
    doc.blocklist !== undefined ||
    doc.lease !== undefined ||
    doc.environments !== undefined ||
    doc.redact !== undefined ||
    doc.redactColumns !== undefined ||
    doc.redact_columns !== undefined ||
    doc.maxRows !== undefined ||
    doc.max_rows !== undefined ||
    doc.timeoutMs !== undefined ||
    doc.timeout_ms !== undefined ||
    doc.focus !== undefined ||
    doc.focusHops !== undefined ||
    doc.focus_hops !== undefined ||
    doc.sqlDir !== undefined ||
    doc.sql_dir !== undefined ||
    doc.relations !== undefined ||
    doc.investigations !== undefined
  ) {
    setTopLevelConfigExtras(registry, {
      ...(doc.blocklist !== undefined ? { blocklist: doc.blocklist } : {}),
      ...(doc.lease !== undefined ? { lease: doc.lease } : {}),
      ...(doc.environments !== undefined ? { environments: doc.environments } : {}),
      ...(doc.redact !== undefined ? { redact: doc.redact } : {}),
      ...(doc.redactColumns !== undefined ? { redactColumns: doc.redactColumns } : {}),
      ...(doc.redact_columns !== undefined ? { redact_columns: doc.redact_columns } : {}),
      ...(doc.maxRows !== undefined ? { maxRows: doc.maxRows } : doc.max_rows !== undefined ? { maxRows: doc.max_rows } : {}),
      ...(doc.timeoutMs !== undefined ? { timeoutMs: doc.timeoutMs } : doc.timeout_ms !== undefined ? { timeoutMs: doc.timeout_ms } : {}),
      ...(doc.focus !== undefined ? { focus: doc.focus } : {}),
      ...(doc.focusHops !== undefined ? { focusHops: doc.focusHops } : doc.focus_hops !== undefined ? { focusHops: doc.focus_hops } : {}),
      ...(doc.sqlDir !== undefined ? { sqlDir: doc.sqlDir } : {}),
      ...(doc.sql_dir !== undefined ? { sql_dir: doc.sql_dir } : {}),
      ...(doc.relations !== undefined ? { relations: doc.relations } : {}),
      ...(doc.investigations !== undefined ? { investigations: doc.investigations } : {}),
    });
  }

  for (const entry of parsedEntries) {
    const added = registry.add(entry.addArg);
    if (entry.database || entry.envName) {
      setConnectionEnvMeta(registry, added.id, {
        ...(entry.database ? { database: entry.database } : {}),
        ...(entry.envName ? { env: entry.envName } : {}),
      });
    }
    if (entry.extras) {
      setConnectionConfigExtras(registry, added.id, entry.extras);
    }
    if (registry instanceof PolicyRegistry) {
      if (entry.blocklist) registry.setConnectionBlocklist(added.id, entry.blocklist);
      if (entry.lease) registry.setConnectionLease(added.id, entry.lease);
      if (entry.redactSpec) registry.setConnectionRedact(added.id, entry.redactSpec);
      if (entry.maxRows !== undefined) registry.setConnectionMaxRows(added.id, entry.maxRows);
      if (entry.timeoutMs !== undefined) registry.setConnectionTimeoutMs(added.id, entry.timeoutMs);
      if (entry.focus) registry.setConnectionFocus(added.id, entry.focus);
      if (entry.relations?.length) registry.setConnectionRelations(added.id, entry.relations);
      if (entry.credentialCommand) registry.setConnectionCredentialCommand(added.id, entry.credentialCommand);
      /* Re-sync pool idle now that explicit `env` metadata has been attached to `added.id`. */
      if (entry.database || entry.envName) registry.setConnectionLease(added.id, entry.lease);
    }
  }

  console.log(`${product()}: ${parsedEntries.length} connection(s) from ${where}`);

  const views = doc.views !== undefined ? parseViewsConfig(doc, where) : [];
  const queries = doc.queries !== undefined ? parseQueriesConfig(doc, where) : [];
  const pages = doc.pages !== undefined ? parsePagesConfig(doc, where) : [];
  const layouts = doc.layouts !== undefined ? parseLayoutsConfig(doc, where) : [];
  const investigations = doc.investigations !== undefined ? parseInvestigationsConfig(doc.investigations, where) : [];

  const activeRaw =
    typeof doc.active === 'string' && doc.active.trim()
      ? doc.active.trim()
      : typeof doc.defaultConnection === 'string' && doc.defaultConnection.trim()
        ? doc.defaultConnection.trim()
        : undefined;

  return {
    registry,
    views,
    queries,
    pages,
    layouts,
    investigations,
    active: activeRaw,
    only: doc.only === true,
    lazy: typeof doc.lazy === 'boolean' ? doc.lazy : mcpMode ? true : undefined,
    lease: sessionLease,
    remainingStdin,
  };
}

/**
 * Upgrade a disk-loaded `Registry` (before any connection has been opened) into
 * a `PolicyRegistry` carrying top-level, environment-tier, env-var, and
 * per-connection policies (`blocklist`, `redact`, `maxRows`, `timeoutMs`,
 * `focus`, `credentialCommand`, `lease`, and isolated `secrets`/`dotenv`
 * variables).
 */
export function applyExtendedDiskConfig(
  baseRegistry: Registry,
  rawConfigText: string | undefined,
  where: string,
  mcpMode: boolean,
  cliOrLease?: string | CliPolicyOverrides,
): { registry: Registry; active?: string; only?: boolean; lazy?: boolean; lease?: LeaseSpec } {
  const cli = normalizeCliOverrides(cliOrLease);
  let doc: Record<string, unknown> = {};
  if (rawConfigText) {
    try {
      const parsed = JSON.parse(rawConfigText);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        doc = parsed as Record<string, unknown>;
      }
    } catch {
      /* Already validated by readStartupConfig. */
    }
  }

  const dotenvVars = typeof doc.dotenv === 'string' ? parseDotenvText(doc.dotenv) : {};
  const envVars = doc.env && typeof doc.env === 'object' && !Array.isArray(doc.env) ? parseEnvObject(doc.env, `${where} "env"`) : {};
  const secretVars = parseEnvObject(doc.secrets, `${where} "secrets"`);
  const environment =
    Object.keys(dotenvVars).length || Object.keys(envVars).length || Object.keys(secretVars).length
      ? Object.freeze({
          ...process.env,
          ...dotenvVars,
          ...envVars,
          ...secretVars,
        })
      : baseRegistry.environment;

  const envPol = parseEnvAndCliPolicies(environment ?? process.env, cli);
  const environmentPolicies = parseEnvironmentPolicies(doc.environments, where);
  const defaultBlocklist = mergeBlocklists(parseBlocklist(doc.blocklist, where), envPol.envBlocklist);
  const topLease = parseLeaseSpec(doc.lease, where);
  const sessionLease = mergeLeaseSpecs(topLease, envPol.envLease);
  if (doc.redact !== undefined && typeof doc.redact !== 'boolean') {
    throw new Error(`${where}: "redact" must be true or false.`);
  }
  const defaultRedact = typeof doc.redact === 'boolean' ? doc.redact : undefined;
  const defaultRedactColumns = mergeRedactColumns(
    parseRedactColumnsSpec(doc.redactColumns, `${where} "redactColumns"`),
    parseRedactColumnsSpec(doc.redact_columns, `${where} "redact_columns"`),
    envPol.envRedactColumns,
  );
  const defaultMaxRows = minDefined(parseMaxRows(doc.maxRows ?? doc.max_rows, `${where} "maxRows"`), envPol.envMaxRows);
  const defaultTimeoutMs = minDefined(parseTimeoutMs(doc.timeoutMs ?? doc.timeout_ms, `${where} "timeoutMs"`), envPol.envTimeoutMs);
  const defaultFocus = parseFocusSpec(doc.focus, doc.focusHops ?? doc.focus_hops, `${where} "focus"`);
  const defaultRelations = parseRelationsConfig(doc.relations, where);
  const defaultCredentialCommand =
    parseCredentialCommand(doc.credentialCommand ?? doc.credential_command, `${where} "credentialCommand"`) ?? envPol.envCredentialCommand;

  const blocklists = new Map<string, BlocklistRules>();
  const connectionLeases = new Map<string, LeaseSpec>();
  const connectionRedacts = new Map<string, { enabled: boolean; columns?: string[] }>();
  const connectionMaxRows = new Map<string, number>();
  const connectionTimeouts = new Map<string, number>();
  const connectionFocus = new Map<string, FocusSpec>();
  const connectionRelations = new Map<string, DeclaredRelationSpec[]>();
  const connectionCredentialCommands = new Map<string, string>();
  const rawConnById = new Map<string, Record<string, unknown>>();
  const existingConfigs = baseRegistry.configs();
  const usedIds = new Set<string>();

  if (Array.isArray(doc.connections)) {
    for (const raw of doc.connections) {
      if (!raw || typeof raw !== 'object') continue;
      const rec = raw as Record<string, unknown>;
      const rawName = typeof rec.name === 'string' ? rec.name.trim() : '';
      const rawUrl = typeof rec.url === 'string' ? rec.url.trim() : '';
      const name = rawName || (rawUrl ? redact(rawUrl) : '');
      if (!name) continue;
      const match =
        existingConfigs.find((c) => c.source === 'config' && c.name === name && !usedIds.has(c.id)) ??
        existingConfigs.find((c) => c.name === name && !usedIds.has(c.id));
      if (!match) continue;
      usedIds.add(match.id);
      rawConnById.set(match.id, rec);
      const connWhere = `${where}: connection "${name}"`;
      const bl = extractConnectionBlocklist(rec, connWhere);
      if (bl) blocklists.set(match.id, bl);
      const ownLease = parseLeaseSpec(rec.lease, connWhere);
      if (ownLease) connectionLeases.set(match.id, ownLease);
      if (rec.redact !== undefined && typeof rec.redact !== 'boolean') {
        throw new Error(`${connWhere}: "redact" must be true or false.`);
      }
      const ownRedactCols = mergeRedactColumns(
        parseRedactColumnsSpec(rec.redactColumns, `${connWhere} "redactColumns"`),
        parseRedactColumnsSpec(rec.redact_columns, `${connWhere} "redact_columns"`),
      );
      if (rec.redact !== undefined || ownRedactCols !== undefined) {
        connectionRedacts.set(match.id, {
          enabled: typeof rec.redact === 'boolean' ? rec.redact : Boolean(ownRedactCols?.length),
          ...(ownRedactCols ? { columns: ownRedactCols } : {}),
        });
      }
      const ownMax = parseMaxRows(rec.maxRows ?? rec.max_rows, `${connWhere} "maxRows"`);
      if (ownMax !== undefined) connectionMaxRows.set(match.id, ownMax);
      const ownTimeout = parseTimeoutMs(rec.timeoutMs ?? rec.timeout_ms, `${connWhere} "timeoutMs"`);
      if (ownTimeout !== undefined) connectionTimeouts.set(match.id, ownTimeout);
      const ownFocus = parseFocusSpec(rec.focus, rec.focusHops ?? rec.focus_hops, `${connWhere} "focus"`);
      if (ownFocus) connectionFocus.set(match.id, ownFocus);
      const ownRelations = parseRelationsConfig(rec.relations, connWhere);
      if (ownRelations.length) connectionRelations.set(match.id, ownRelations);
      const ownCredCmd = parseCredentialCommand(rec.credentialCommand ?? rec.credential_command, `${connWhere} "credentialCommand"`);
      if (ownCredCmd) connectionCredentialCommands.set(match.id, ownCredCmd);
    }
  }

  const needsPolicy = Boolean(
    defaultBlocklist ||
    sessionLease ||
    environmentPolicies.size > 0 ||
    defaultRedact !== undefined ||
    envPol.forceRedact ||
    defaultRedactColumns ||
    defaultMaxRows !== undefined ||
    defaultTimeoutMs !== undefined ||
    defaultFocus ||
    envPol.cliFocus ||
    defaultRelations.length > 0 ||
    defaultCredentialCommand ||
    blocklists.size > 0 ||
    connectionLeases.size > 0 ||
    connectionRedacts.size > 0 ||
    connectionMaxRows.size > 0 ||
    connectionTimeouts.size > 0 ||
    connectionFocus.size > 0 ||
    connectionRelations.size > 0 ||
    connectionCredentialCommands.size > 0,
  );
  let registry: Registry = baseRegistry;

  if (needsPolicy || environment !== baseRegistry.environment) {
    const next = needsPolicy
      ? new PolicyRegistry({
          environment,
          defaultBlocklist,
          blocklists,
          connectionLeases,
          sessionLease,
          environmentPolicies,
          defaultRedact,
          forceRedact: envPol.forceRedact,
          defaultRedactColumns,
          connectionRedacts,
          defaultMaxRows,
          connectionMaxRows,
          defaultTimeoutMs,
          connectionTimeouts,
          defaultFocus,
          cliFocus: envPol.cliFocus,
          connectionFocus,
          defaultRelations,
          connectionRelations,
          defaultCredentialCommand,
          connectionCredentialCommands,
          mcpMode,
        })
      : new Registry(environment ? { environment } : {});

    next.sections = baseRegistry.sections;
    for (const svc of baseRegistry.serviceConfigs()) next.addService(svc);
    for (const kept of baseRegistry.keptEntries()) next.keep(kept);
    for (const cfg of existingConfigs) {
      const meta = getConnectionEnvMeta(baseRegistry, cfg.id);
      const rawConn = rawConnById.get(cfg.id);
      const matchedEnvPol = resolveEnvPolicyFromMap(environmentPolicies, {
        id: cfg.id,
        name: cfg.name,
        url: cfg.url,
        database: meta?.database,
        env: meta?.env,
      });
      const writable =
        rawConn?.writable !== undefined ? cfg.writable : matchedEnvPol?.writable !== undefined ? matchedEnvPol.writable : cfg.writable;
      const rows = rawConn?.rows !== undefined ? cfg.rows : matchedEnvPol?.rows === false ? false : cfg.rows;
      if (rows === false && writable === true) {
        throw new Error(`${where}: connection "${cfg.name}" is both "writable" and "rows": false (via environment policy).`);
      }
      next.add({ ...cfg, writable, rows });
      if (meta) setConnectionEnvMeta(next, cfg.id, meta);
      const extras = getConnectionConfigExtras(baseRegistry, cfg.id);
      if (extras) setConnectionConfigExtras(next, cfg.id, extras);
      if (next instanceof PolicyRegistry) {
        next.setConnectionLease(cfg.id, connectionLeases.get(cfg.id));
      }
    }
    if (baseRegistry.active && next.has(baseRegistry.active)) {
      next.setActive(baseRegistry.active);
    }
    const topExtras = getTopLevelConfigExtras(baseRegistry);
    if (topExtras) setTopLevelConfigExtras(next, topExtras);
    registry = next;
  }

  if (rawConfigText) {
    loadConfigEnvMeta(registry, rawConfigText);
  } else if (
    doc.blocklist !== undefined ||
    doc.lease !== undefined ||
    doc.environments !== undefined ||
    doc.redact !== undefined ||
    doc.redactColumns !== undefined ||
    doc.maxRows !== undefined ||
    doc.timeoutMs !== undefined ||
    doc.focus !== undefined ||
    doc.focusHops !== undefined ||
    doc.relations !== undefined ||
    doc.investigations !== undefined
  ) {
    setTopLevelConfigExtras(registry, {
      ...(doc.blocklist !== undefined ? { blocklist: doc.blocklist } : {}),
      ...(doc.lease !== undefined ? { lease: doc.lease } : {}),
      ...(doc.environments !== undefined ? { environments: doc.environments } : {}),
      ...(doc.redact !== undefined ? { redact: doc.redact } : {}),
      ...(doc.redactColumns !== undefined ? { redactColumns: doc.redactColumns } : {}),
      ...(doc.maxRows !== undefined ? { maxRows: doc.maxRows } : {}),
      ...(doc.timeoutMs !== undefined ? { timeoutMs: doc.timeoutMs } : {}),
      ...(doc.focus !== undefined ? { focus: doc.focus } : {}),
      ...(doc.focusHops !== undefined ? { focusHops: doc.focusHops } : {}),
      ...(doc.relations !== undefined ? { relations: doc.relations } : {}),
      ...(doc.investigations !== undefined ? { investigations: doc.investigations } : {}),
    });
  }

  const active =
    typeof doc.active === 'string' && doc.active.trim()
      ? doc.active.trim()
      : typeof doc.defaultConnection === 'string' && doc.defaultConnection.trim()
        ? doc.defaultConnection.trim()
        : undefined;

  return {
    registry,
    active,
    only: doc.only === true,
    lazy: typeof doc.lazy === 'boolean' ? doc.lazy : undefined,
    lease: sessionLease,
  };
}
