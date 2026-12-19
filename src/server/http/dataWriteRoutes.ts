/**
 * The database browser's POST routes that change data beyond a record: raw
 * SQL and Undo. A record's update, insert and delete are both products'
 * (recordWrites.ts), and this product's part of them is `BROWSER_WRITES`:
 * the connection's `writable` flag, and every write journaled for the Undo
 * below. An App has neither: it refuses raw SQL among its diagnostic tools,
 * and a save is corrected by another save.
 */
import {
  clampLimit,
  StatementStopped,
  withCancellation,
  attributeAction,
  history,
  latestRevertible,
  recordWrite as recordJournalWrite,
  revert,
  summarise,
} from '@mistriwork/engine/host';
import { writeRefusal } from '@mistriwork/engine/server/http/writeRefusal.js';
import { send, sendResource } from '@mistriwork/engine/server/http/reply.js';
import type { PostContext } from '@mistriwork/engine/server/http/context.js';
import type { RecordHooks } from '@mistriwork/engine/server/http/recordWrites.js';
import { normalizeSqlDialect, splitSqlStatements } from '../../shared/sqlScript.js';
import { addSessionEgress, getConnectionRuntimePolicy, getSessionEgress, withRowBudgetLock } from '../mcp/toolkit.js';

const MAX_SCRIPT_STATEMENTS = 50;
const revertLocks = new Map<string, Promise<void>>();

async function withRevertLock<T>(connection: string, fn: () => Promise<T>): Promise<T> {
  const prev = revertLocks.get(connection) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.catch(() => {}).then(() => current);
  revertLocks.set(connection, chained);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (revertLocks.get(connection) === chained) revertLocks.delete(connection);
  }
}

async function runSqlWithTimeout<T>(
  stop: AbortController,
  timeoutMs: number | undefined,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (timeoutMs === undefined) return withCancellation(stop.signal, () => work(stop.signal));
  const timeoutCtrl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timeoutCtrl.abort();
      reject(new StatementStopped('timeout', timeoutMs));
    }, timeoutMs);
    timer.unref();
  });
  const combined = AbortSignal.any([stop.signal, timeoutCtrl.signal]);
  try {
    const task = withCancellation(combined, () => work(combined));
    task.catch(() => {});
    const out = await Promise.race([task, deadline]);
    if (timeoutCtrl.signal.aborted && !stop.signal.aborted) {
      throw new StatementStopped('timeout', timeoutMs);
    }
    return out;
  } catch (err) {
    if (timeoutCtrl.signal.aborted && !stop.signal.aborted) {
      throw new StatementStopped('timeout', timeoutMs, { cause: err });
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** The record writes in the database browser: the connection's `writable` flag and the grant, said in its own words. */
export const BROWSER_WRITES: RecordHooks = {
  gates: {
    write: (post, tableId, update) => writeRefusal(post.registry, undefined, post.connection, tableId, post.resources, post.access, update),
  },
};

export async function dataWriteRoutes(post: PostContext): Promise<boolean> {
  const { res, path, body, adapter, schema, registry, connection, who } = post;

  /**
   * Run a statement the user wrote.
   *
   * The safety argument is made in the adapter, not here — see `runSql` in
   * adapter.ts. What this adds is the permission question, which is the same
   * one /api/update asks and gets the same answer: writing needs a connection
   * whose config says so.
   */
  if (path === '/api/sql') {
    if (!adapter.runSql) {
      /* An adapter without runSql is one where a statement could name what the server keeps out (an HTTP source). */
      send(res, 501, { error: `${schema.dialect} connections cannot run SQL in this build.` });
      return true;
    }
    const text = String(body.text ?? '').trim();
    if (!text) {
      send(res, 400, { error: 'Nothing to run.' });
      return true;
    }

    const write = body.write === true;
    /* A raw write names no single table; an App server refuses /api/sql before this. */
    const refused = write ? writeRefusal(registry, undefined, connection, undefined) : null;
    if (refused) {
      send(res, 403, { error: refused, code: 'forbidden' });
      return true;
    }

    const policy = connection ? getConnectionRuntimePolicy(registry, connection) : undefined;
    const execute = async () => {
      let limit = clampLimit(body.limit);
      if (connection && policy?.maxRows !== undefined) {
        const already = getSessionEgress(registry, connection);
        const remaining = policy.maxRows - already;
        if (remaining <= 0) {
          send(res, 403, {
            error: `Session row budget exhausted on "${connection}" (${already}/${policy.maxRows} rows read). Narrow your session or raise "maxRows".`,
            code: 'limit',
          });
          return true;
        }
        limit = Math.min(limit, remaining);
      }

      try {
        /* A read runs as the MCP sql tool's does: stoppable, under the same cap. On SQLite that is a process of its own
           (sqlite.ts runSql), so a statement that never ends is killed at the cap, or when the browser leaves,
           instead of blocking every request this server answers. */
        const stop = new AbortController();
        const left = () => {
          if (!res.writableEnded) stop.abort();
        };
        res.once('close', left);
        const result = await runSqlWithTimeout(stop, policy?.timeoutMs, () =>
          adapter.runSql!({
            text,
            limit,
            write,
            ...(policy?.timeoutMs !== undefined ? { timeoutMs: policy.timeoutMs } : {}),
            /* The same refusal the MCP sql tool makes: tablewalk's own runtime tables (__mistri_*) are not this editor's to read or change. */
            refuseReserved: true,
          }),
        ).finally(() => res.off('close', left));
        if (connection && Array.isArray(result.rows) && result.rows.length > 0) {
          addSessionEgress(registry, connection, result.rows.length);
        }
        /* A raw write is history too — listed, and marked as what it is: a
           statement with no general inverse, which undo will not guess at.
           The MCP `sql` tool never writes; this route was the one place a
           write could land unrecorded, so the browser's history was missing
           exactly the writes least easy to reason back from. */
        if (write) {
          recordJournalWrite(connection!, {
            kind: 'sql',
            ...(who ? { by: who } : {}),
            summary: summarise('sql', [], text.length > 80 ? `${text.slice(0, 77)}…` : text),
            revertible: false,
            reason: 'Raw SQL has no general inverse. Undo what it changed with another statement.',
            steps: [],
          });
        }
        send(res, 200, result);
        return true;
      } catch (err) {
        /* The database's own message, not ours. "cannot execute DELETE in a
           read-only transaction" says exactly what happened and why, and any
           paraphrase would say less. Answered as 200 with `errors` because a
           statement that does not run is the user's to fix, and the client
           renders it beside the editor rather than as a failed request. */
        send(res, 200, { errors: [{ message: (err as Error).message }] });
        return true;
      }
    };

    return connection && policy?.maxRows !== undefined ? withRowBudgetLock(registry, connection, execute) : execute();
  }

  /**
   * Run a multi-statement SQL script sequentially, stopping on the first error.
   * Each statement still passes through `adapter.runSql` with the same read-only /
   * writable / reserved-table / limit / cancellation rules as `/api/sql`.
   */
  if (path === '/api/sql/script') {
    if (!adapter.runSql) {
      send(res, 501, { error: `${schema.dialect} connections cannot run SQL in this build.` });
      return true;
    }
    const text = String(body.text ?? '').trim();
    if (!text) {
      send(res, 400, { error: 'Nothing to run.' });
      return true;
    }
    const dialect = normalizeSqlDialect(schema.dialect);
    const parts = splitSqlStatements(text, dialect);
    if (!parts.length) {
      send(res, 400, { error: 'Nothing to run.' });
      return true;
    }
    if (parts.length > MAX_SCRIPT_STATEMENTS) {
      send(res, 400, { error: `A SQL script may contain at most ${MAX_SCRIPT_STATEMENTS} statements at once (${parts.length} found).` });
      return true;
    }
    const write = body.write === true;
    const refused = write ? writeRefusal(registry, undefined, connection, undefined) : null;
    if (refused) {
      send(res, 403, { error: refused, code: 'forbidden' });
      return true;
    }

    const policy = connection ? getConnectionRuntimePolicy(registry, connection) : undefined;
    const executeScript = async () => {
      const stop = new AbortController();
      const left = () => {
        if (!res.writableEnded) stop.abort();
      };
      res.once('close', left);

      const baseLimit = clampLimit(body.limit);
      const statements: Array<{
        index: number;
        sql: string;
        startLine: number;
        endLine: number;
        ok: boolean;
        ms: number;
        columns?: string[];
        rows?: unknown[][];
        truncated?: boolean;
        bounded?: boolean;
        affected?: number;
        error?: string;
      }> = [];
      let stoppedAt: number | undefined;
      let totalMs = 0;

      try {
        for (const stmt of parts) {
          if (stop.signal.aborted) break;
          const started = Date.now();
          let stmtLimit = baseLimit;
          if (connection && policy?.maxRows !== undefined) {
            const already = getSessionEgress(registry, connection);
            const remaining = policy.maxRows - already;
            if (remaining <= 0) {
              stoppedAt = stmt.index;
              statements.push({
                index: stmt.index,
                sql: stmt.text,
                startLine: stmt.startLine,
                endLine: stmt.endLine,
                ok: false,
                ms: 0,
                error: `Session row budget exhausted on "${connection}" (${already}/${policy.maxRows} rows read). Narrow your session or raise "maxRows".`,
              });
              break;
            }
            stmtLimit = Math.min(stmtLimit, remaining);
          }
          try {
            const result = await runSqlWithTimeout(stop, policy?.timeoutMs, () =>
              adapter.runSql!({
                text: stmt.text,
                limit: stmtLimit,
                write,
                ...(policy?.timeoutMs !== undefined ? { timeoutMs: policy.timeoutMs } : {}),
                refuseReserved: true,
              }),
            );
            const ms = typeof result.ms === 'number' ? result.ms : Date.now() - started;
            totalMs += ms;
            if (connection && Array.isArray(result.rows) && result.rows.length > 0) {
              addSessionEgress(registry, connection, result.rows.length);
            }
            statements.push({
              index: stmt.index,
              sql: stmt.text,
              startLine: stmt.startLine,
              endLine: stmt.endLine,
              ok: true,
              ms,
              ...(result.columns ? { columns: result.columns } : {}),
              ...(result.rows ? { rows: result.rows } : {}),
              ...(result.truncated !== undefined ? { truncated: result.truncated } : {}),
              ...(result.bounded !== undefined ? { bounded: result.bounded } : {}),
              ...(result.affected !== undefined ? { affected: result.affected } : {}),
            });
          } catch (err) {
            const ms = Date.now() - started;
            totalMs += ms;
            stoppedAt = stmt.index;
            statements.push({
              index: stmt.index,
              sql: stmt.text,
              startLine: stmt.startLine,
              endLine: stmt.endLine,
              ok: false,
              ms,
              error: (err as Error).message,
            });
            break;
          }
        }
      } finally {
        res.off('close', left);
      }

      const succeeded = statements.filter((s) => s.ok).length;
      if (write && succeeded > 0) {
        const lead = parts[0].text.replace(/\s+/g, ' ');
        const headline = `${succeeded}/${parts.length} statements: ${lead}`;
        recordJournalWrite(connection!, {
          kind: 'sql',
          ...(who ? { by: who } : {}),
          summary: summarise('sql', [], headline.length > 80 ? `${headline.slice(0, 77)}…` : headline),
          revertible: false,
          reason: 'Raw SQL scripts have no general inverse. Undo what they changed with another statement.',
          steps: [],
        });
      }

      send(res, 200, {
        statements,
        totalMs,
        totalStatements: parts.length,
        ...(stoppedAt !== undefined ? { stoppedAt } : {}),
      });
      return true;
    };

    return connection && policy?.maxRows !== undefined ? withRowBudgetLock(registry, connection, executeScript) : executeScript();
  }

  /**
   * Undo, one door out from the browser's own.
   *
   * The browser used to keep its own stack of what it had written and put the
   * old values back itself. That covered edits made in this tab and nothing
   * else — not an insert, not a delete, and not a single thing an agent did
   * over MCP. The journal is the one record of what happened to this
   * database, so this is where undo lives now and the browser asks.
   */
  if (path === '/api/revert') {
    if (!registry.configOf(connection)?.writable) {
      send(res, 403, {
        ...(body.confirm === true ? { outcome: 'not_applied' } : {}),
        error: `"${registry.configOf(connection)?.name ?? connection}" is read-only, so there is nothing to undo.`,
      });
      return true;
    }
    if (body.confirm === true && (typeof body.expectedId !== 'number' || !Number.isSafeInteger(body.expectedId) || body.expectedId <= 0)) {
      send(res, 400, {
        reverted: false,
        outcome: 'not_applied',
        error: 'Undo requires the positive safe-integer expectedId from the history preview. List the history before confirming.',
      });
      return true;
    }
    if (body.confirm !== true) {
      const ordered = history(connection, 50);
      const next = latestRevertible(ordered);
      sendResource(res, path, 200, {
        reverted: false,
        writes: ordered
          .slice(0, typeof body.limit === 'number' ? Math.max(1, Math.min(50, body.limit)) : 10)
          .map(({ steps: _steps, connection: _c, principal: _principal, app: _app, ...rest }) => rest),
        next: next ? { id: next.id, kind: next.kind, at: next.at, summary: next.summary } : undefined,
      });
      return true;
    }
    return withRevertLock(connection!, async () => {
      const ordered = history(connection, 50);
      const next = latestRevertible(ordered);
      if (body.expectedId !== next?.id) {
        send(res, 409, {
          reverted: false,
          outcome: 'not_applied',
          error: 'The undo history changed. This save can no longer be undone here.',
        });
        return true;
      }
      if (!next) {
        sendResource(res, path, 200, {
          reverted: false,
          outcome: 'not_applied',
          errors: [{ message: 'Nothing in this session can be undone.' }],
        });
        return true;
      }
      const result = await attributeAction('Undo', () => revert(adapter, next.connection, next));
      const undone = {
        undone: { id: next.id, kind: next.kind, summary: next.summary },
        steps: result.steps,
      };
      if (result.reverted) {
        sendResource(res, path, 200, { ...undone, reverted: true, outcome: result.outcome });
        return true;
      }
      sendResource(res, path, 200, {
        ...undone,
        reverted: false,
        outcome: result.outcome,
        errors: result.errors?.map((message) => ({ message })),
      });
      return true;
    });
  }

  if (path === '/api/sql/xlsx') {
    const columns = Array.isArray(body.columns) ? body.columns.map(String) : [];
    const rawRows = Array.isArray(body.rows) ? body.rows : [];
    if (!columns.length) {
      send(res, 400, { error: 'Exporting .xlsx requires at least one column.' });
      return true;
    }
    if (rawRows.length > 50_000) {
      send(res, 400, { error: 'Excel export is capped at 50,000 rows.' });
      return true;
    }
    const { buildXlsx, XLSX_MIME } = await import('@mistriwork/engine/server/http/xlsxExport.js');
    const objects = rawRows.map((entry) => {
      if (Array.isArray(entry)) {
        return Object.fromEntries(columns.map((c, i) => [c, entry[i] ?? null]));
      }
      if (entry && typeof entry === 'object') {
        const rec = entry as Record<string, unknown>;
        return Object.fromEntries(columns.map((c) => [c, rec[c] ?? null]));
      }
      return {};
    });
    const sheetName = typeof body.sheetName === 'string' && body.sheetName.trim() ? body.sheetName.trim() : 'SQL Result';
    const workbook = buildXlsx({ sheetName, columns, rows: objects });
    send(res, 200, {
      base64: workbook.toString('base64'),
      mime: XLSX_MIME,
      filename: `${sheetName.replace(/[^a-zA-Z0-9._-]+/g, '_')}.xlsx`,
    });
    return true;
  }

  return false;
}
