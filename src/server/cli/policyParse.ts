/**
 * Pure policy, lease, environment, and credential-command parsers shared by
 * `PolicyRegistry` and `vaultConfig`.
 */
import { extractConnectionBlocklist, mergeBlocklists, parseBlocklist, type BlocklistRules } from '../blocklist.js';
import { parseFocusSpec, type FocusSpec } from '../focus.js';
import { classifyEnvTier, resolveConnectionEnvironment } from '../../shared/environments.js';
import { redact, scrubSecrets } from '@mistriwork/engine/host';

export interface LeaseSpec {
  idleSeconds?: number;
  maxSeconds?: number;
  exitOnExpire?: boolean;
}

export interface EnvironmentPolicySpec {
  writable?: boolean;
  rows?: boolean;
  lease?: LeaseSpec;
  blocklist?: BlocklistRules;
  redact?: boolean;
  redactColumns?: string[];
  maxRows?: number;
  timeoutMs?: number;
  focus?: FocusSpec;
}

export interface CliPolicyOverrides {
  lease?: string;
  maxRows?: string;
  redact?: boolean;
  timeoutMs?: string;
  focus?: string;
  focusHops?: string;
}

/** Parse seconds from `120`, `"120"`, `"120s"`, `"5m"`, `"1h"`, `"500ms"`. */
export function parseDurationSeconds(raw: unknown, where: string): number {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) {
      throw new Error(`${where} must be a positive number of seconds, not ${JSON.stringify(raw)}.`);
    }
    return raw;
  }
  if (typeof raw === 'string') {
    const m = /^(\d+(?:\.\d+)?)\s*(ms|s|sec|secs|m|min|mins|h|hr|hrs)?$/i.exec(raw.trim());
    if (!m) {
      throw new Error(`${where} must be a positive duration like 60, "60s", or "5m", not ${JSON.stringify(raw)}.`);
    }
    const n = Number(m[1]);
    const unit = (m[2] ?? 's').toLowerCase();
    const seconds = unit === 'ms' ? n / 1000 : unit.startsWith('m') ? n * 60 : unit.startsWith('h') ? n * 3600 : n;
    if (!Number.isFinite(seconds) || seconds <= 0) {
      throw new Error(`${where} must be greater than zero.`);
    }
    return seconds;
  }
  throw new Error(`${where} must be a number of seconds or duration string, not ${JSON.stringify(raw)}.`);
}

export function parseLeaseSpec(raw: unknown, where: string): LeaseSpec | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === 'number' || typeof raw === 'string') {
    const maxSeconds = parseDurationSeconds(raw, `${where} "lease"`);
    return {
      maxSeconds,
      idleSeconds: Math.min(60, maxSeconds),
      exitOnExpire: true,
    };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(
      `${where}: "lease" must be seconds (e.g. 120) or { "idleSeconds"?: number, "maxSeconds"?: number, "exitOnExpire"?: boolean }.`,
    );
  }
  const rec = raw as Record<string, unknown>;
  const allowed = new Set(['idleSeconds', 'maxSeconds', 'ttlSeconds', 'seconds', 'exitOnExpire']);
  const unknown = Object.keys(rec).filter((k) => !allowed.has(k));
  if (unknown.length) {
    throw new Error(
      `${where}: unknown key ${unknown.map((k) => `"${k}"`).join(', ')} in "lease" (expected idleSeconds, maxSeconds, exitOnExpire).`,
    );
  }
  const maxRaw = rec.maxSeconds ?? rec.ttlSeconds ?? rec.seconds;
  const idleSeconds = rec.idleSeconds !== undefined ? parseDurationSeconds(rec.idleSeconds, `${where} lease.idleSeconds`) : undefined;
  const maxSeconds = maxRaw !== undefined ? parseDurationSeconds(maxRaw, `${where} lease.maxSeconds`) : undefined;
  if (rec.exitOnExpire !== undefined && typeof rec.exitOnExpire !== 'boolean') {
    throw new Error(`${where}: lease.exitOnExpire must be true or false.`);
  }
  if (idleSeconds === undefined && maxSeconds === undefined) return undefined;
  return {
    ...(idleSeconds !== undefined ? { idleSeconds } : {}),
    ...(maxSeconds !== undefined ? { maxSeconds } : {}),
    exitOnExpire: rec.exitOnExpire !== false,
  };
}

export function mergeLeaseSpecs(base?: LeaseSpec, override?: LeaseSpec): LeaseSpec | undefined {
  if (!base && !override) return undefined;
  const idleCandidates = [base?.idleSeconds, override?.idleSeconds].filter((n): n is number => n !== undefined);
  const maxCandidates = [base?.maxSeconds, override?.maxSeconds].filter((n): n is number => n !== undefined);
  return {
    ...(idleCandidates.length ? { idleSeconds: Math.min(...idleCandidates) } : {}),
    ...(maxCandidates.length ? { maxSeconds: Math.min(...maxCandidates) } : {}),
    exitOnExpire: override?.exitOnExpire ?? base?.exitOnExpire ?? true,
  };
}

/** Parse `.env`-formatted text into key/value pairs without mutating `process.env`. */
export function parseDotenvText(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const stripped = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eq = stripped.indexOf('=');
    if (eq <= 0) continue;
    const key = stripped.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let val = stripped.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      const quote = val[0];
      val = val.slice(1, -1);
      if (quote === '"') {
        val = val.replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
      }
    } else {
      const hashAt = val.indexOf(' #');
      if (hashAt >= 0) val = val.slice(0, hashAt).trim();
    }
    out[key] = val;
  }
  return out;
}

export function parseEnvObject(raw: unknown, where: string): Record<string, string> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${where} must be an object mapping environment variable names to string values.`);
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) {
      throw new Error(`${where}: invalid variable name "${k}".`);
    }
    if (v === undefined || v === null) continue;
    if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') {
      throw new Error(`${where}["${k}"] must be a string, number, or boolean.`);
    }
    out[k] = String(v);
  }
  return out;
}

export function validateHiddenShape(raw: unknown, where: string): Record<string, string[]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Object.keys(raw).length) {
    throw new Error(`${where}: "hidden" must be an object of table -> column names.`);
  }
  for (const [table, cols] of Object.entries(raw as Record<string, unknown>)) {
    if (
      !table.trim() ||
      !Array.isArray(cols) ||
      !cols.length ||
      cols.some((c) => typeof c !== 'string' || !c.trim() || /^\*+$/.test(c.trim()))
    ) {
      throw new Error(`${where}: "hidden" for "${table}" must be a non-empty list of column patterns (not "*").`);
    }
  }
  return raw as Record<string, string[]>;
}

export function normalizeCliOverrides(cliOrLease?: string | CliPolicyOverrides): CliPolicyOverrides {
  if (!cliOrLease) return {};
  return typeof cliOrLease === 'string' ? { lease: cliOrLease } : cliOrLease;
}

export function parseMaxRows(raw: unknown, where: string): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const num = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw.trim()) : NaN;
  if (!Number.isInteger(num) || num <= 0) {
    throw new Error(`${where} must be a positive whole number of rows, not ${JSON.stringify(raw)}.`);
  }
  return num;
}

export function parseRedactColumnsSpec(raw: unknown, where: string): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    if (trimmed.startsWith('[')) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch (err) {
        throw new Error(`${where} is not valid JSON: ${(err as Error).message}`);
      }
      return parseRedactColumnsSpec(parsed, where);
    }
    const cols = trimmed
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    return cols.length ? cols : undefined;
  }
  if (!Array.isArray(raw)) {
    throw new Error(`${where} must be an array of column names (e.g. ["internal_memo", "invoice.notes"]).`);
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim()) {
      throw new Error(`${where} entries must be non-empty strings, not ${JSON.stringify(item)}.`);
    }
    const clean = item.trim();
    if (!out.includes(clean)) out.push(clean);
  }
  return out.length ? out : undefined;
}

export function mergeRedactColumns(...lists: Array<readonly string[] | undefined>): string[] | undefined {
  const out: string[] = [];
  for (const list of lists) {
    if (!list) continue;
    for (const item of list) {
      if (!out.includes(item)) out.push(item);
    }
  }
  return out.length ? out : undefined;
}

export function minDefined(...nums: Array<number | undefined>): number | undefined {
  const valid = nums.filter((n): n is number => n !== undefined);
  return valid.length ? Math.min(...valid) : undefined;
}

export function parseTimeoutMs(raw: unknown, where: string): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) {
      throw new Error(`${where} must be a positive number of milliseconds, not ${JSON.stringify(raw)}.`);
    }
    return Math.max(1, Math.round(raw));
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      if (!Number.isFinite(n) || n <= 0) {
        throw new Error(`${where} must be greater than zero.`);
      }
      return Math.max(1, Math.round(n));
    }
    const m = /^(\d+(?:\.\d+)?)\s*(ms|s|sec|secs|m|min|mins)$/i.exec(trimmed);
    if (!m) {
      throw new Error(`${where} must be milliseconds (e.g. 2500) or a duration like "500ms" or "5s", not ${JSON.stringify(raw)}.`);
    }
    const n = Number(m[1]);
    const unit = m[2].toLowerCase();
    const ms = unit === 'ms' ? n : unit.startsWith('m') ? n * 60_000 : n * 1_000;
    if (!Number.isFinite(ms) || ms <= 0) {
      throw new Error(`${where} must be greater than zero.`);
    }
    return Math.max(1, Math.round(ms));
  }
  throw new Error(`${where} must be a positive number of milliseconds or duration string, not ${JSON.stringify(raw)}.`);
}

export function parseCredentialCommand(raw: unknown, where: string): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error(`${where} must be a non-empty shell command string.`);
  }
  return raw.trim();
}

export async function executeCredentialCommand(
  cmd: string,
  connId: string,
  connName: string,
  baseEnv: NodeJS.ProcessEnv | undefined,
): Promise<Record<string, string>> {
  const { execFile } = await import('node:child_process');
  const shell = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';
  const shellArgs = process.platform === 'win32' ? ['/d', '/s', '/c', cmd] : ['-c', cmd];
  const stdout = await new Promise<string>((resolvePromise, rejectPromise) => {
    execFile(
      shell,
      shellArgs,
      {
        timeout: 10_000,
        maxBuffer: 1024 * 1024,
        env: {
          ...process.env,
          ...(baseEnv ?? {}),
          TABLEWALK_CONNECTION_ID: connId,
          TABLEWALK_CONNECTION_NAME: connName,
        },
      },
      (err, out, stderr) => {
        if (err) {
          const code = (err as { code?: unknown }).code;
          const stderrSummary = typeof stderr === 'string' && stderr.trim() ? `: ${scrubSecrets(stderr.trim().slice(0, 160), '')}` : '';
          rejectPromise(
            new Error(`credentialCommand for "${connName}" failed${code !== undefined ? ` (exit ${String(code)})` : ''}${stderrSummary}`),
          );
          return;
        }
        resolvePromise(out);
      },
    );
  });

  const trimmed = stdout.trim();
  if (!trimmed) return {};
  if (trimmed.startsWith('{')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      throw new Error(`credentialCommand for "${connName}" returned invalid JSON: ${(err as Error).message}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`credentialCommand for "${connName}" must return a JSON object or KEY=VALUE lines.`);
    }
    const rec = parsed as Record<string, unknown>;
    const hasNested =
      (rec.dotenv !== undefined && typeof rec.dotenv === 'string') ||
      (rec.env !== undefined && typeof rec.env === 'object' && !Array.isArray(rec.env)) ||
      (rec.secrets !== undefined && typeof rec.secrets === 'object' && !Array.isArray(rec.secrets)) ||
      (rec.variables !== undefined && typeof rec.variables === 'object' && !Array.isArray(rec.variables));
    if (hasNested) {
      return {
        ...(typeof rec.dotenv === 'string' ? parseDotenvText(rec.dotenv) : {}),
        ...(rec.variables ? parseEnvObject(rec.variables, 'credentialCommand "variables"') : {}),
        ...(rec.env ? parseEnvObject(rec.env, 'credentialCommand "env"') : {}),
        ...(rec.secrets ? parseEnvObject(rec.secrets, 'credentialCommand "secrets"') : {}),
      };
    }
    return parseEnvObject(rec, 'credentialCommand output');
  }
  return parseDotenvText(trimmed);
}

export function mergeEnvironmentPolicies(
  base?: EnvironmentPolicySpec,
  override?: EnvironmentPolicySpec,
): EnvironmentPolicySpec | undefined {
  if (!base && !override) return undefined;
  const writable = override?.writable ?? base?.writable;
  const rows = override?.rows ?? base?.rows;
  const lease = mergeLeaseSpecs(base?.lease, override?.lease);
  const blocklist = mergeBlocklists(base?.blocklist, override?.blocklist);
  const redact = override?.redact ?? base?.redact;
  const redactColumns = mergeRedactColumns(base?.redactColumns, override?.redactColumns);
  const maxRows = minDefined(base?.maxRows, override?.maxRows);
  const timeoutMs = minDefined(base?.timeoutMs, override?.timeoutMs);
  const focus = override?.focus ?? base?.focus;
  return {
    ...(writable !== undefined ? { writable } : {}),
    ...(rows !== undefined ? { rows } : {}),
    ...(lease ? { lease } : {}),
    ...(blocklist ? { blocklist } : {}),
    ...(redact !== undefined ? { redact } : {}),
    ...(redactColumns ? { redactColumns } : {}),
    ...(maxRows !== undefined ? { maxRows } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(focus ? { focus } : {}),
  };
}

export function parseEnvironmentPolicies(raw: unknown, where: string): Map<string, EnvironmentPolicySpec> {
  const out = new Map<string, EnvironmentPolicySpec>();
  if (raw === undefined || raw === null) return out;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(
      `${where}: "environments" must be an object mapping environment or tier names (e.g. "staging", "prod") to policy objects.`,
    );
  }
  const allowedKeys = new Set([
    'writable',
    'rows',
    'lease',
    'blocklist',
    'blockedTables',
    'blockedFields',
    'blockedColumns',
    'redact',
    'redactColumns',
    'redact_columns',
    'maxRows',
    'max_rows',
    'timeoutMs',
    'timeout_ms',
    'focus',
    'focusHops',
    'focus_hops',
  ]);
  for (const [rawKey, rawVal] of Object.entries(raw as Record<string, unknown>)) {
    const key = rawKey.trim().toLowerCase();
    if (!key) throw new Error(`${where}: "environments" has an empty environment name.`);
    if (!rawVal || typeof rawVal !== 'object' || Array.isArray(rawVal)) {
      throw new Error(`${where}: environments["${rawKey}"] must be an object.`);
    }
    const rec = rawVal as Record<string, unknown>;
    const unknown = Object.keys(rec).filter((k) => !allowedKeys.has(k));
    if (unknown.length) {
      throw new Error(
        `${where}: unknown key ${unknown.map((k) => `"${k}"`).join(', ')} in environments["${rawKey}"] ` +
          '(expected writable, rows, lease, blocklist, blockedTables, blockedFields, redact, redactColumns, maxRows, timeoutMs, focus, focusHops).',
      );
    }
    const label = `${where}: environments["${rawKey}"]`;
    if (rec.writable !== undefined && typeof rec.writable !== 'boolean') {
      throw new Error(`${label}: "writable" must be true or false.`);
    }
    if (rec.rows !== undefined && typeof rec.rows !== 'boolean') {
      throw new Error(`${label}: "rows" must be true or false.`);
    }
    if (rec.rows === false && rec.writable === true) {
      throw new Error(`${label} cannot set both "writable": true and "rows": false.`);
    }
    if (rec.redact !== undefined && typeof rec.redact !== 'boolean') {
      throw new Error(`${label}: "redact" must be true or false.`);
    }
    const lease = parseLeaseSpec(rec.lease, label);
    const blocklist = extractConnectionBlocklist(rec, label);
    const redactColumns = mergeRedactColumns(
      parseRedactColumnsSpec(rec.redactColumns, `${label} "redactColumns"`),
      parseRedactColumnsSpec(rec.redact_columns, `${label} "redact_columns"`),
    );
    const maxRows = parseMaxRows(rec.maxRows ?? rec.max_rows, `${label} "maxRows"`);
    const timeoutMs = parseTimeoutMs(rec.timeoutMs ?? rec.timeout_ms, `${label} "timeoutMs"`);
    const focus = parseFocusSpec(rec.focus, rec.focusHops ?? rec.focus_hops, `${label} "focus"`);
    out.set(key, {
      ...(rec.writable !== undefined ? { writable: rec.writable } : {}),
      ...(rec.rows !== undefined ? { rows: rec.rows } : {}),
      ...(lease ? { lease } : {}),
      ...(blocklist ? { blocklist } : {}),
      ...(rec.redact !== undefined ? { redact: rec.redact } : {}),
      ...(redactColumns ? { redactColumns } : {}),
      ...(maxRows !== undefined ? { maxRows } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(focus ? { focus } : {}),
    });
  }
  return out;
}

export function resolveEnvPolicyFromMap(
  map: ReadonlyMap<string, EnvironmentPolicySpec>,
  conn: { id: string; name: string; url: string; database?: string; env?: string },
): EnvironmentPolicySpec | undefined {
  if (!map.size) return undefined;
  const detail = redact(conn.url);
  const envInfo = resolveConnectionEnvironment({
    id: conn.id,
    name: conn.name,
    detail,
    database: conn.database,
    env: conn.env,
  });
  const tier = envInfo.tier !== 'other' ? envInfo.tier : classifyEnvTier(envInfo.env, detail);
  const tierPol = tier !== 'other' ? map.get(tier) : undefined;
  const exactKey = envInfo.env?.trim().toLowerCase();
  const exactPol = exactKey && exactKey !== tier ? map.get(exactKey) : undefined;
  return mergeEnvironmentPolicies(tierPol, exactPol);
}

function parseCsvOrJsonList(raw: string, where: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      return JSON.parse(trimmed);
    } catch (err) {
      throw new Error(`${where} is not valid JSON: ${(err as Error).message}`);
    }
  }
  return trimmed
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function parseEnvAndCliPolicies(
  env: NodeJS.ProcessEnv | undefined,
  cli: CliPolicyOverrides,
): {
  envBlocklist?: BlocklistRules;
  envLease?: LeaseSpec;
  forceRedact?: boolean;
  envRedactColumns?: string[];
  envMaxRows?: number;
  envTimeoutMs?: number;
  cliFocus?: FocusSpec;
  envCredentialCommand?: string;
} {
  const source = env ?? process.env;
  let envBlocklist: BlocklistRules | undefined;
  if (source.TABLEWALK_BLOCKLIST?.trim()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(source.TABLEWALK_BLOCKLIST.trim());
    } catch (err) {
      throw new Error(`TABLEWALK_BLOCKLIST is not valid JSON: ${(err as Error).message}`);
    }
    envBlocklist = parseBlocklist(parsed, 'TABLEWALK_BLOCKLIST');
  }
  const tablesRaw = source.TABLEWALK_BLOCKED_TABLES?.trim()
    ? parseCsvOrJsonList(source.TABLEWALK_BLOCKED_TABLES, 'TABLEWALK_BLOCKED_TABLES')
    : undefined;
  const fieldsRaw = source.TABLEWALK_BLOCKED_FIELDS?.trim()
    ? parseCsvOrJsonList(source.TABLEWALK_BLOCKED_FIELDS, 'TABLEWALK_BLOCKED_FIELDS')
    : undefined;
  const colsRaw = source.TABLEWALK_BLOCKED_COLUMNS?.trim()
    ? parseCsvOrJsonList(source.TABLEWALK_BLOCKED_COLUMNS, 'TABLEWALK_BLOCKED_COLUMNS')
    : undefined;
  if (tablesRaw !== undefined || fieldsRaw !== undefined || colsRaw !== undefined) {
    envBlocklist = extractConnectionBlocklist(
      {
        ...(tablesRaw !== undefined ? { blockedTables: tablesRaw } : {}),
        ...(fieldsRaw !== undefined ? { blockedFields: fieldsRaw } : {}),
        ...(colsRaw !== undefined ? { blockedColumns: colsRaw } : {}),
      },
      'environment variables',
      envBlocklist,
    );
  }

  const envLeaseFromVar = source.TABLEWALK_LEASE?.trim()
    ? (() => {
        const raw = source.TABLEWALK_LEASE.trim();
        if (raw.startsWith('{')) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(raw);
          } catch (err) {
            throw new Error(`TABLEWALK_LEASE is not valid JSON: ${(err as Error).message}`);
          }
          return parseLeaseSpec(parsed, 'TABLEWALK_LEASE');
        }
        return parseLeaseSpec(raw, 'TABLEWALK_LEASE');
      })()
    : undefined;
  const cliLease = cli.lease ? parseLeaseSpec(cli.lease, '--lease') : undefined;
  const envLease = mergeLeaseSpecs(envLeaseFromVar, cliLease);

  const redactVar = source.TABLEWALK_REDACT?.trim().toLowerCase();
  if (redactVar && !['1', 'true', 'yes', '0', 'false', 'no'].includes(redactVar)) {
    throw new Error(`TABLEWALK_REDACT must be 1/true or 0/false, not ${JSON.stringify(source.TABLEWALK_REDACT)}.`);
  }
  const forceRedact = cli.redact === true || redactVar === '1' || redactVar === 'true' || redactVar === 'yes' ? true : undefined;
  const envRedactColumns = source.TABLEWALK_REDACT_COLUMNS?.trim()
    ? parseRedactColumnsSpec(source.TABLEWALK_REDACT_COLUMNS, 'TABLEWALK_REDACT_COLUMNS')
    : undefined;

  const envMaxRows = minDefined(
    source.TABLEWALK_MAX_ROWS?.trim() ? parseMaxRows(source.TABLEWALK_MAX_ROWS, 'TABLEWALK_MAX_ROWS') : undefined,
    cli.maxRows !== undefined ? parseMaxRows(cli.maxRows, '--max-rows') : undefined,
  );

  const envTimeoutMs = minDefined(
    source.TABLEWALK_TIMEOUT_MS?.trim() ? parseTimeoutMs(source.TABLEWALK_TIMEOUT_MS, 'TABLEWALK_TIMEOUT_MS') : undefined,
    cli.timeoutMs !== undefined ? parseTimeoutMs(cli.timeoutMs, '--timeout-ms') : undefined,
  );

  const rawFocus = cli.focus ?? source.TABLEWALK_FOCUS;
  const rawFocusHops = cli.focusHops ?? source.TABLEWALK_FOCUS_HOPS;
  if (rawFocus === undefined && cli.focusHops !== undefined) {
    throw new Error('--focus-hops requires --focus <tables> (or TABLEWALK_FOCUS).');
  }
  const cliFocus = rawFocus ? parseFocusSpec(rawFocus, rawFocusHops, cli.focus !== undefined ? '--focus' : 'TABLEWALK_FOCUS') : undefined;

  const envCredentialCommand = source.TABLEWALK_CREDENTIAL_COMMAND?.trim()
    ? parseCredentialCommand(source.TABLEWALK_CREDENTIAL_COMMAND, 'TABLEWALK_CREDENTIAL_COMMAND')
    : undefined;

  return {
    ...(envBlocklist ? { envBlocklist } : {}),
    ...(envLease ? { envLease } : {}),
    ...(forceRedact ? { forceRedact } : {}),
    ...(envRedactColumns ? { envRedactColumns } : {}),
    ...(envMaxRows !== undefined ? { envMaxRows } : {}),
    ...(envTimeoutMs !== undefined ? { envTimeoutMs } : {}),
    ...(cliFocus ? { cliFocus } : {}),
    ...(envCredentialCommand ? { envCredentialCommand } : {}),
  };
}
