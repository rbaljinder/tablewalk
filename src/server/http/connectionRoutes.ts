/**
 * Connection management: what this server is running, who is asking, and the
 * session-only registry edits the standalone browser's connection form makes.
 * An App server (the mistri package's) answers the first two in its own words and refuses the rest.
 */
import { redact, saveConfig, scrubSecrets, storeSecret, connect, resolveConnection, UNTRUSTED_NETWORK } from '@mistriwork/engine/host';
import { configLocations } from '@mistriwork/engine/server/config/locations.js';
import { layoutsFor, pagesPath } from '@mistriwork/engine/server/layouts.js';
import { isSample, markSample } from '../demo.js';
import { productVersion } from '@mistriwork/engine/server/product.js';
import { untrustedTargetRefusal } from '@mistriwork/engine/server/http/trust.js';
import { readBounded, readJson, send } from '@mistriwork/engine/server/http/reply.js';
import type { RequestContext } from '@mistriwork/engine/server/http/context.js';
import { getConnectionSqlDir } from '../sqlWorkspace.js';
import { resolveConnectionEnvironment } from '../../shared/environments.js';
import {
  agentActivity,
  agentTools,
  answerMcpHttp,
  getConnectionConfigExtras,
  getConnectionEnvMeta,
  getConnectionRuntimePolicy,
  getTopLevelConfigExtras,
  listEnrichedConnections,
  removeConnectionEnvMeta,
  setConnectionEnvMeta,
} from '../mcp.js';

const MIN_CONNECT_TIMEOUT_MS = 1_000;
const MAX_CONNECT_TIMEOUT_MS = 120_000;
const MIN_QUERY_TIMEOUT_MS = 1_000;
const MAX_QUERY_TIMEOUT_MS = 3_600_000;

interface PoolPatch {
  connectTimeoutMs?: number | null;
  queryTimeoutMs?: number | null;
}

function parsePoolTimeouts(raw: unknown): { patch?: PoolPatch; error?: string } {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) return { error: 'pool must be an object.' };
  const input = raw as Record<string, unknown>;
  const patch: PoolPatch = {};
  for (const key of Object.keys(input)) {
    if (key !== 'connectTimeoutMs' && key !== 'queryTimeoutMs') {
      return { error: `Unknown pool setting "${key}". Expected "connectTimeoutMs" or "queryTimeoutMs".` };
    }
  }
  if ('connectTimeoutMs' in input) {
    const v = input.connectTimeoutMs;
    if (v === null || v === '') patch.connectTimeoutMs = null;
    else if (typeof v === 'number' && Number.isInteger(v) && v >= MIN_CONNECT_TIMEOUT_MS && v <= MAX_CONNECT_TIMEOUT_MS) {
      patch.connectTimeoutMs = v;
    } else {
      return {
        error: `connectTimeoutMs must be whole milliseconds from ${MIN_CONNECT_TIMEOUT_MS} to ${MAX_CONNECT_TIMEOUT_MS}.`,
      };
    }
  }
  if ('queryTimeoutMs' in input) {
    const v = input.queryTimeoutMs;
    if (v === null || v === '') patch.queryTimeoutMs = null;
    else if (typeof v === 'number' && Number.isInteger(v) && v >= MIN_QUERY_TIMEOUT_MS && v <= MAX_QUERY_TIMEOUT_MS) {
      patch.queryTimeoutMs = v;
    } else {
      return {
        error: `queryTimeoutMs must be whole milliseconds from ${MIN_QUERY_TIMEOUT_MS} to ${MAX_QUERY_TIMEOUT_MS}.`,
      };
    }
  }
  return Object.keys(patch).length > 0 ? { patch } : {};
}

function mergePoolPatch(
  existing: NonNullable<ReturnType<RequestContext['registry']['configOf']>>['pool'] | undefined,
  patch: PoolPatch,
): NonNullable<ReturnType<RequestContext['registry']['configOf']>>['pool'] | undefined {
  const next = { ...(existing ?? {}) };
  if ('connectTimeoutMs' in patch) {
    if (patch.connectTimeoutMs === null) delete next.connectTimeoutMs;
    else next.connectTimeoutMs = patch.connectTimeoutMs;
  }
  if ('queryTimeoutMs' in patch) {
    if (patch.queryTimeoutMs === null) delete next.queryTimeoutMs;
    else next.queryTimeoutMs = patch.queryTimeoutMs;
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

/** Public connection list for HTTP: attaches environment topology and non-secret pool settings when configured. */
function wireConnections(registry: RequestContext['registry']) {
  return listEnrichedConnections(registry).map(({ database, env, tier, explicit, siblings, ...base }) => {
    const cfgPool = registry.configOf(base.id)?.pool;
    const pool =
      cfgPool && Object.keys(cfgPool).length > 0
        ? {
            ...(cfgPool.read !== undefined ? { read: cfgPool.read } : {}),
            ...(cfgPool.idleSeconds !== undefined ? { idleSeconds: cfgPool.idleSeconds } : {}),
            ...(cfgPool.minIdle !== undefined ? { minIdle: cfgPool.minIdle } : {}),
            ...(cfgPool.connectTimeoutMs !== undefined ? { connectTimeoutMs: cfgPool.connectTimeoutMs } : {}),
            ...(cfgPool.queryTimeoutMs !== undefined ? { queryTimeoutMs: cfgPool.queryTimeoutMs } : {}),
          }
        : undefined;
    const hasSqlWorkspace = Boolean(getConnectionSqlDir(registry, base.id));
    const withPool = {
      ...base,
      ...(isSample(registry, base.id) ? { sample: true } : {}),
      ...(pool ? { pool } : {}),
      ...(hasSqlWorkspace ? { hasSqlWorkspace: true } : {}),
    };
    return env || explicit || siblings.length > 0
      ? {
          ...withPool,
          database,
          ...(env ? { env } : {}),
          tier,
          ...(explicit ? { explicit: true } : {}),
          siblings,
        }
      : withPool;
  });
}

/** Session connections added from the page: enough for any real session, bounded so an exposed listener cannot grow the registry forever. */
const MAX_SESSION_CONNECTIONS = 32;
const MCP_HTTP_BODY_LIMIT = 4 * 1024 * 1024;

export async function connectionRoutes(ctx: RequestContext): Promise<boolean> {
  const { req, res, url, path, registry, configPath, configViews, configQueries, configPages, bound, mount, identity, trusted } = ctx;

  /* ---------- connection management & shared MCP ---------- */

  if (path === '/mcp') {
    if (!trusted) {
      send(res, 403, {
        error:
          'MCP over HTTP is served only on loopback so an exposed browser listener does not open an unauthenticated agent port. ' +
          'Bind tablewalk to 127.0.0.1 (the default), or run tablewalk --mcp over stdio.',
      });
      return true;
    }
    if (req.method !== 'POST') {
      res.setHeader('allow', 'POST');
      send(res, 405, { error: 'Method not allowed. Send MCP JSON-RPC requests with POST.' });
      return true;
    }
    const raw = await readBounded(req, MCP_HTTP_BODY_LIMIT);
    if (!raw) {
      send(res, 413, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'MCP request body is too large.' } });
      return true;
    }
    let payload: unknown;
    try {
      payload = JSON.parse(raw.toString('utf8'));
    } catch {
      send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Request body is not valid JSON.' } });
      return true;
    }
    const controller = new AbortController();
    res.once('close', () => {
      if (!res.writableEnded) controller.abort();
    });
    const reply = await answerMcpHttp(
      registry,
      {
        views: configViews,
        queries: configQueries,
        pages: configPages,
        savedPages: (connection) => layoutsFor(connection, pagesPath()),
      },
      payload,
      { version: productVersion() ?? '0.0.0', signal: controller.signal, trusted },
    );
    if (reply === undefined) {
      res.writeHead(202).end();
      return true;
    }
    send(res, 200, reply);
    return true;
  }

  /**
   * The MCP tools, for the agent console: the Workbench's (an App server
   * refuses them). The same list, from the same function, that
   * tools/list answers over stdio — including the rule that write tools exist
   * only where some connection's config allows any.
   */
  if (path === '/api/agent/tools' && (req.method === 'GET' || req.method === 'HEAD')) {
    send(res, 200, { tools: agentTools(registry, { trusted }) });
    return true;
  }
  if (path === '/api/agent/activity' && (req.method === 'GET' || req.method === 'HEAD')) {
    res.setHeader('cache-control', 'no-store');
    if (!trusted) {
      send(res, 200, { seq: 0, calls: [], egress: {}, maxRows: {}, mcpEndpoint: null });
      return true;
    }
    const since = Number(url.searchParams.get('since') ?? '0');
    const hostShown =
      bound.host === '127.0.0.1' ? 'localhost' : bound.host.includes(':') && !bound.host.startsWith('[') ? `[${bound.host}]` : bound.host;
    send(res, 200, {
      ...agentActivity(registry, Number.isFinite(since) && since > 0 ? Math.floor(since) : 0),
      mcpEndpoint: `http://${hostShown}:${bound.port}${mount.base}/mcp`,
    });
    return true;
  }
  if (path === '/api/runtime') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      send(res, 405, { error: 'Method not allowed.' });
      return true;
    }
    send(res, 200, { appConfigured: false });
    return true;
  }

  if (path === '/api/connections/redacted' && (req.method === 'GET' || req.method === 'HEAD')) {
    const requested = url.searchParams.get('id')?.trim() || registry.active;
    if (!requested || !registry.configOf(requested)) {
      send(res, 200, { connection: requested ?? null, redacted: false, tables: {} });
      return true;
    }
    const policy = getConnectionRuntimePolicy(registry, requested);
    if (!policy?.redactsRows) {
      send(res, 200, { connection: requested, redacted: false, tables: {} });
      return true;
    }
    try {
      const { schema } = await registry.open(requested);
      const { redactedColumnsByTable } = await import('../mask.js');
      send(res, 200, {
        connection: requested,
        redacted: true,
        tables: redactedColumnsByTable(schema, { columns: policy.redactColumns }),
      });
    } catch {
      send(res, 200, { connection: requested, redacted: true, tables: {} });
    }
    return true;
  }

  if (path === '/api/connections' && req.method !== 'POST') {
    send(res, 200, {
      connections: wireConnections(registry),
      active: registry.active,
      appConfigured: false,
    });
    return true;
  }

  /* Whether the browser on this listener is the operator — see `clientTrusted`.
     Decided once per request and consulted by every route below that takes a
     database address, a file path, or a place to write from the client. */

  /* Who the server thinks is asking, for a client that wants to say so. */
  if (path === '/api/whoami') {
    res.setHeader('cache-control', 'no-store');
    send(res, 200, { who: identity.who ?? null, header: bound.identityHeader ?? null, signedIn: false });
    return true;
  }

  /**
   * Try a connection without keeping it.
   *
   * Adding was the only way to find out whether a target worked, and a failed
   * add leaves an entry behind — on purpose, so a mistyped password is a
   * correction rather than a retype. That is right for adding and wrong for
   * checking: someone who is not sure yet should not have to tidy up after
   * asking.
   *
   * It opens and introspects, because a URL that connects and cannot be read
   * is not a working connection, then closes. Nothing is registered, nothing
   * is written, and the secret is scrubbed out of any failure the same way
   * the registry scrubs its own.
   */
  if (path === '/api/connections/test' && req.method === 'POST') {
    const body = await readJson(req);
    const target = String(body.url ?? '').trim();
    if (!target) {
      send(res, 400, { error: 'A url is required.' });
      return true;
    }
    if (!trusted) {
      const why = untrustedTargetRefusal(target);
      if (why) {
        send(res, 403, { error: why });
        return true;
      }
    }

    const poolParsed = parsePoolTimeouts(body.pool);
    if (poolParsed.error) {
      send(res, 400, { error: poolParsed.error });
      return true;
    }

    let adapter;
    let resolvedUrl: string | undefined;
    try {
      const resolved = await resolveConnection(String(body.name ?? '').trim() || 'test', target, {
        secrets: trusted,
        environment: registry.environment,
      });
      resolvedUrl = resolved.url;
      const testPool = mergePoolPatch(undefined, poolParsed.patch ?? {});
      const schemas = Array.isArray(body.schemas)
        ? body.schemas.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
        : [];
      adapter = connect(resolved.url, {
        schemas,
        label: 'test',
        ...(trusted ? {} : { network: UNTRUSTED_NETWORK }),
        ...(testPool && /^postgres(ql)?:\/\//i.test(resolved.url)
          ? {
              postgres: {
                ...(testPool.connectTimeoutMs !== undefined ? { connectTimeoutMs: testPool.connectTimeoutMs } : {}),
                ...(testPool.queryTimeoutMs !== undefined ? { queryTimeoutMs: testPool.queryTimeoutMs } : {}),
              },
            }
          : {}),
      });
      const schema = await adapter.introspect();
      send(res, 200, {
        ok: true,
        dialect: schema.dialect,
        tables: schema.tables.length,
        /* Where the password came from, since the answer to "will this work"
           includes "and where did the credential come from" — a connection
           that works because a password is sitting in the URL is a different
           answer from one that works from the keychain. */
        secret: resolved.source,
        warning: resolved.warning,
      });
      return true;
    } catch (err) {
      const scrubbed = scrubSecrets(scrubSecrets((err as Error).message, target), resolvedUrl ?? '');
      send(res, 200, { ok: false, error: scrubbed });
      return true;
    } finally {
      await adapter?.close().catch(() => {});
    }
  }

  /**
   * Build the sample database and open it.
   *
   * The welcome screen's "try it" button, serving the same throwaway database
   * `--demo` does so the first thing a fresh install can do is walk something.
   * Session-only, like every runtime add: written to the temp directory,
   * rebuilt on each call so it never drifts from the schema this version
   * knows, and gone when the process exits. A second click reuses the demo
   * already open rather than stacking another onto the list.
   */
  if (path === '/api/connections/demo' && req.method === 'POST') {
    if (!trusted) {
      send(res, 403, {
        error:
          'This server is reachable beyond this machine, so the sample database can only be built from the machine ' +
          'running tablewalk (or start with --demo).',
      });
      return true;
    }
    const existing = registry.list().find((c) => isSample(registry, c.id));
    if (existing) {
      registry.setActive(existing.id);
      send(res, 200, { connections: wireConnections(registry), active: registry.active, added: existing.id });
      return true;
    }
    const { demoDatabaseFile, makeDemoDatabase, seedDemoDatabase } = await import('@mistriwork/engine/server/demo.js');
    const file = demoDatabaseFile();
    try {
      makeDemoDatabase(file);
      seedDemoDatabase(file, { scale: 150 });
    } catch (err) {
      send(res, 500, { error: `Could not build the sample database: ${(err as Error).message}` });
      return true;
    }
    const previous = registry.active;
    const added = registry.add({ name: 'demo', url: file, source: 'session' });
    try {
      await registry.open(added.id);
      markSample(added);
      registry.setActive(added.id);
    } catch (err) {
      registry.setActive(previous);
      send(res, 500, { error: (err as Error).message });
      return true;
    }
    send(res, 200, { connections: wireConnections(registry), active: registry.active, added: added.id });
    return true;
  }

  if (path === '/api/connections' && req.method === 'POST') {
    /* Adding a connection at runtime is session-only — it is deliberately
       not written back to the config file, because a browser page silently
       editing a file on disk is a surprise nobody asked for. */
    const body = await readJson(req);
    const target = String(body.url ?? '').trim();
    if (!target) {
      send(res, 400, { error: 'A url is required.' });
      return true;
    }
    if (!trusted) {
      const why = untrustedTargetRefusal(target);
      if (why) {
        send(res, 403, { error: why });
        return true;
      }
    }
    const poolParsed = parsePoolTimeouts(body.pool);
    if (poolParsed.error) {
      send(res, 400, { error: poolParsed.error });
      return true;
    }
    const pool = poolParsed.patch ? mergePoolPatch(undefined, poolParsed.patch) : undefined;
    if (registry.configs().filter((c) => c.source === 'session').length >= MAX_SESSION_CONNECTIONS) {
      send(res, 429, {
        error: `At most ${MAX_SESSION_CONNECTIONS} session connections can be kept at once. Remove one before adding another.`,
      });
      return true;
    }
    /* Kept so a failed add can put it back. `add` makes the first connection
       active before anything has tried to dial it, so an add that then failed
       to open left the application pointed at a connection that had never
       worked — and every later request answering with its error, including
       the ones for the connection that *did* work. */
    const previous = registry.active;
    const added = registry.add(
      {
        name: String(body.name ?? '').trim() || redact(target),
        url: target,
        schemas: Array.isArray(body.schemas) ? (body.schemas as string[]) : undefined,
        ...(pool ? { pool } : {}),
        source: 'session',
      },
      { untrusted: !trusted },
    );
    const database = typeof body.database === 'string' ? body.database.trim() : '';
    const env = typeof body.env === 'string' ? body.env.trim() : '';
    if (database || env) {
      setConnectionEnvMeta(registry, added.id, {
        ...(database ? { database } : {}),
        ...(env ? { env } : {}),
      });
    }
    try {
      await registry.open(added.id);
    } catch (err) {
      registry.setActive(previous);
      send(res, 400, {
        error: (err as Error).message,
        id: added.id,
        added: added.id,
        connections: wireConnections(registry),
        active: registry.active,
      });
      return true;
    }
    send(res, 200, { connections: wireConnections(registry), active: registry.active, added: added.id });
    return true;
  }

  /**
   * Edit a connection.
   *
   * In the running session only. Making it permanent is a separate, explicit
   * act — see /api/connections/save — because a browser page quietly editing
   * a file on disk is a surprise nobody asked for.
   */
  if (path === '/api/connections/update' && req.method === 'POST') {
    const body = await readJson(req);
    const id = String(body.id ?? '');
    if (!registry.has(id)) {
      send(res, 404, { error: `No connection called "${id}".` });
      return true;
    }

    const patch: Record<string, unknown> = {};
    if (typeof body.name === 'string' && body.name.trim()) patch.name = body.name.trim();
    if (typeof body.url === 'string' && body.url.trim()) patch.url = body.url.trim();
    if (Array.isArray(body.schemas)) {
      patch.schemas = body.schemas.filter((s): s is string => typeof s === 'string' && s.trim().length > 0);
    }
    const poolParsed = parsePoolTimeouts(body.pool);
    if (poolParsed.error) {
      send(res, 400, { error: poolParsed.error });
      return true;
    }
    let poolChanged = false;
    if (poolParsed.patch) {
      patch.pool = mergePoolPatch(registry.configOf(id)?.pool, poolParsed.patch);
      poolChanged = true;
    }
    const hasDatabase = typeof body.database === 'string';
    const hasEnv = typeof body.env === 'string';

    if (!trusted) {
      /* A connection the operator wrote into the config is not the network's
         to redirect or re-tier (`url`, `schemas`, `pool`, `database`, `env`, or
         a rename that would alter its resolved environment policy tier).
         Harmless display renames on a config connection and edits to a session
         connection remain allowed. */
      const entry = registry.configs().find((c) => c.id === id);
      if (entry && entry.source !== 'session') {
        const meta = getConnectionEnvMeta(registry, id);
        const renameChangesTier =
          typeof patch.name === 'string' &&
          (() => {
            const before = resolveConnectionEnvironment({ id, name: entry.name, database: meta?.database, env: meta?.env });
            const after = resolveConnectionEnvironment({ id, name: patch.name as string, database: meta?.database, env: meta?.env });
            return before.tier !== after.tier || before.env !== after.env;
          })();
        if (patch.url || patch.schemas || poolChanged || hasDatabase || hasEnv || renameChangesTier) {
          send(res, 403, {
            error: `"${entry.name}" comes from the config file and cannot be modified from here. ` + 'Edit tablewalk.json on the server.',
          });
          return true;
        }
      }
      const why = typeof patch.url === 'string' ? untrustedTargetRefusal(patch.url) : null;
      if (why) {
        send(res, 403, { error: why });
        return true;
      }
    }

    try {
      if (Object.keys(patch).length > 0) {
        await registry.update(id, patch, { untrusted: !trusted });
        /* Opened straight away when the target changed, so a typo fails here
           rather than the next time someone clicks the connection. */
        if (patch.url || patch.schemas || poolChanged) await registry.open(id);
      }
      if (hasDatabase || hasEnv) {
        const prevMeta = getConnectionEnvMeta(registry, id) ?? {};
        setConnectionEnvMeta(registry, id, {
          database: hasDatabase ? String(body.database).trim() || undefined : prevMeta.database,
          env: hasEnv ? String(body.env).trim() || undefined : prevMeta.env,
        });
      }
    } catch (err) {
      send(res, 400, { error: (err as Error).message, connections: wireConnections(registry) });
      return true;
    }
    send(res, 200, { connections: wireConnections(registry), active: registry.active });
    return true;
  }

  if (path === '/api/connections/remove' && req.method === 'POST') {
    const body = await readJson(req);
    const id = String(body.id ?? '');
    if (!registry.has(id)) {
      send(res, 404, { error: `No connection called "${id}".` });
      return true;
    }
    if (!trusted) {
      /* As update: a connection the operator wrote into the config is not the network's to drop, because
         every other reader of this server loses it. A session connection is the client's own. */
      const entry = registry.configs().find((c) => c.id === id);
      if (entry && entry.source !== 'session') {
        send(res, 403, {
          error: `"${entry.name}" comes from the config file and cannot be removed from here. Edit tablewalk.json on the server.`,
        });
        return true;
      }
    }
    try {
      await registry.remove(id);
      removeConnectionEnvMeta(registry, id);
    } catch (err) {
      send(res, 400, { error: (err as Error).message });
      return true;
    }
    send(res, 200, { connections: wireConnections(registry), active: registry.active });
    return true;
  }

  /**
   * Write the current connections to a config file.
   *
   * The one place a page is allowed to change a file on disk, and only because
   * someone pressed a button that named the file it was about to write. The
   * path is echoed back so the UI can say what happened rather than implying
   * it.
   */
  if (path === '/api/connections/save' && req.method === 'POST') {
    /* Saving writes this machine's config file and moves passwords into its
       keychain. From a browser on another machine that is a stranger editing
       the operator's config — and choosing the path to write it to. */
    if (!trusted) {
      send(res, 403, {
        error:
          'This server is reachable beyond this machine, so connections are saved from the machine ' +
          'running tablewalk: edit tablewalk.json there.',
      });
      return true;
    }
    const body = await readJson(req);
    const target = typeof body.path === 'string' && body.path.trim() ? body.path.trim() : (configPath ?? configLocations()[0]);
    /* Passwords come out of the URL before the file is written.

       `storeSecret` was written for exactly this and nothing called it, so
       the guarantee in its own comment — "the URL that gets written to disk
       never contains the password" — was not in force: a connection added
       with `postgres://user:hunter2@host/db` put `hunter2` in the config
       file, in plaintext, for anyone the file is later shared or committed
       with.

       The secret goes where the OS keeps secrets (the keychain) or into a
       credentials file at 0600, and the URL keeps its user and loses its
       password. `resolveConnection` puts it back by connection name on the
       next open, which is the mechanism that already existed and had nothing
       feeding it. */
    const moved: Array<{ name: string; stored: 'keychain' | 'file' }> = [];
    for (const config of registry.configs()) {
      const result = await storeSecret(config.name, config.url).catch(() => undefined);
      if (!result) continue;
      /* The live connection is already open and stays open; this changes what
         is remembered about it, so the write below and the next start both
         see the URL without the secret. `rewriteUrl` rather than `update`,
         because the database has not changed — only where its password is
         kept — and a retarget would close the adapter and drop the writable
         flag the file is about to record. */
      try {
        registry.rewriteUrl(config.id, result.url);
      } catch {
        continue;
      }
      moved.push({ name: config.name, stored: result.stored });
    }

    try {
      // The cache and search services travel with it: saving must not delete what it does not list.
      const configs = registry.configs();
      await saveConfig(target, configs, registry.serviceConfigs(), registry.sections, registry.keptEntries());
      const topExtras = getTopLevelConfigExtras(registry);
      const hasConnExtras = configs.some((c) => Boolean(getConnectionEnvMeta(registry, c.id) || getConnectionConfigExtras(registry, c.id)));
      if (topExtras || hasConnExtras) {
        const { readFile, writeFile } = await import('node:fs/promises');
        const parsed = JSON.parse(await readFile(target, 'utf8')) as Record<string, unknown> & {
          connections?: Array<Record<string, unknown>>;
        };
        if (topExtras) {
          for (const [k, v] of Object.entries(topExtras)) {
            if (v !== undefined && parsed[k] === undefined) {
              parsed[k] = v;
            }
          }
        }
        if (hasConnExtras && Array.isArray(parsed.connections)) {
          const used = new Set<number>();
          for (const cfg of configs) {
            const meta = getConnectionEnvMeta(registry, cfg.id);
            const extras = getConnectionConfigExtras(registry, cfg.id);
            const idx = parsed.connections.findIndex((entry, i) => !used.has(i) && entry && entry.name === cfg.name);
            if (idx >= 0) {
              used.add(idx);
              if (meta?.database) parsed.connections[idx].database = meta.database;
              if (meta?.env) parsed.connections[idx].env = meta.env;
              if (extras) {
                for (const [k, v] of Object.entries(extras)) {
                  if (v !== undefined) parsed.connections[idx][k] = v;
                }
              }
            }
          }
        }
        await writeFile(target, `${JSON.stringify(parsed, null, 2)}\n`);
      }
    } catch (err) {
      send(res, 500, { error: `Could not write ${target}: ${(err as Error).message}` });
      return true;
    }
    send(res, 200, {
      path: target,
      count: registry.configs().length,
      /* Said rather than done silently: moving somebody's password is a
         helpful thing to do and a surprising thing to discover. */
      secrets: moved,
    });
    return true;
  }

  if (path === '/api/connections/select' && req.method === 'POST') {
    const body = await readJson(req);
    const id = String(body.id ?? '');
    if (!registry.has(id)) {
      send(res, 404, { error: `No connection called "${id}".` });
      return true;
    }
    /* Not gated on `trusted`: anyone who can reach an exposed server already reads every connection, so choosing which
       one the page shows exposes nothing new, and refusing it would break a container with several. */
    try {
      const { schema } = await registry.open(id);
      registry.setActive(id);
      send(res, 200, { active: id, schema });
    } catch (err) {
      send(res, 400, { error: (err as Error).message });
    }
    return true;
  }

  if (path === '/api/connections/refresh' && req.method === 'POST') {
    const body = await readJson(req);
    const id = String(body.id ?? registry.active ?? '');
    if (!registry.has(id)) {
      send(res, 404, { error: `No connection called "${id}".` });
      return true;
    }
    try {
      const { schema } = await registry.refresh(id);
      send(res, 200, { schema });
    } catch (err) {
      send(res, 400, { error: (err as Error).message });
    }
    return true;
  }

  return false;
}
