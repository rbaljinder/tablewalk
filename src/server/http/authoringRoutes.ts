/**
 * The database browser's POST routes that author rather than change data:
 * stored layouts and saved pages, the agent console's tool call, and a view
 * compiled without running. An App's rooms are its definition, so an App
 * server refuses the first two and the last two are its diagnostic tools,
 * which it does not offer. A page's plans, a record's references and a list's
 * saved filters are both products' (the engine's pageRoutes).
 */
import { isDeepStrictEqual } from 'node:util';
import { layoutsFor, pagesPath, writeLayout, type StoredLayout } from '@mistriwork/engine/server/layouts.js';
import { normaliseView, styleFor } from '@mistriwork/engine/server/resourceReadHttp.js';
import { runTool } from '../mcp.js';
import { shelfOf } from '../mcp/shelf.js';
import { investigationsFor } from '../../shared/investigations.js';
import { attributeWrites } from '@mistriwork/engine/host';
import { PathError, compileView, explainView, parseViewQuery } from '@mistriwork/engine/shared/view.js';
import { parsePagesConfig, suggestPage, validatePage, type PageDef } from '@mistriwork/engine/shared/page.js';
import type { PageHooks } from '@mistriwork/engine/server/http/pageRoutes.js';
import { refuse, send } from '@mistriwork/engine/server/http/reply.js';
import type { PostContext } from '@mistriwork/engine/server/http/context.js';

/** The page routes in the database browser: a table's suggested page is the schema's, and its rules are the connection's. */
export const BROWSER_PAGES: PageHooks = { suggested: (post, table) => suggestPage(post.schema, table) };

// Serializing the file write alone would let two editors both pass the
// comparison. All browser page writes, including legacy clients, queue here.
let pageWrites = Promise.resolve();

// The planner checks predicates when opening a record. Check them here too,
// before a misspelling can break a shared page for other readers.
function checkPage(schema: PostContext['schema'], page: PageDef) {
  const checked = validatePage(schema, page);
  if (checked.error) throw new Error(checked.error);
  for (const section of checked.sections) {
    if (section.kind !== 'timeline' && section.kind !== 'list' && section.kind !== 'metric' && section.kind !== 'breakdown') continue;
    for (const source of section.kind === 'timeline' ? section.streams : [section]) {
      if (!source.filter || !source.from) continue;
      const [problem] = parseViewQuery(schema, source.from, source.filter).errors;
      if (problem) throw new Error((section.title || source.from) + ' · ' + problem.message);
    }
  }
}

export async function authoringRoutes(post: PostContext, trusted = true): Promise<boolean> {
  const { res, path, body, schema, registry, connection } = post;

  // Return committed tablewalk.json investigations scoped to this connection.
  if (path === '/api/investigations') {
    const label = registry.list().find((c) => c.id === connection)?.name;
    const investigations = investigationsFor(shelfOf(registry).investigations, connection, label);
    send(res, 200, { investigations });
    return true;
  }

  // Check a copy against this connection without saving a page or reading rows.
  if (path === '/api/pages/check-template') {
    try {
      const [page] = parsePagesConfig({ pages: [body.page] }, 'Page template');
      checkPage(schema, page);
      send(res, 200, { ok: true });
    } catch (err) {
      send(res, 400, { error: (err as Error).message });
    }
    return true;
  }

  /* Not refused for an untrusted client, though it writes a file under this machine's config directory: the client has no
     way yet to hide the save control when the server is exposed (/api/runtime carries no such flag), and a 403 there is a
     silent failure. Gate it together with that flag. */
  /**
   * Store a record layout, or remove one.
   *
   * Keyed by connection so a layout built against one database does not
   * quietly apply to another that happens to have a table of the same name.
   */
  if (path === '/api/layouts') {
    const table = String(body.table ?? '');
    if (!table) {
      send(res, 400, { error: 'A layout needs a table.' });
      return true;
    }
    const layout = body.layout === null ? null : (body.layout as StoredLayout | undefined);
    if (layout !== null && (!layout || typeof layout !== 'object')) {
      send(res, 400, { error: 'A layout must be an object, or null to remove it.' });
      return true;
    }
    try {
      await writeLayout(connection, table, layout);
    } catch (err) {
      send(res, 500, { error: `The layout file could not be written: ${(err as Error).message}` });
      return true;
    }
    send(res, 200, { ok: true });
    return true;
  }

  /**
   * Store a saved page, or remove one. The layout endpoint's twin: keyed by
   * connection, written through the same one-writer chain. A successful
   * response acknowledges the file write, not a browser-local draft.
   */
  if (path === '/api/pages/save') {
    const id = String(body.id ?? '');
    if (!id) {
      send(res, 400, { error: 'A page needs an id.' });
      return true;
    }
    const page = body.page === null ? null : (body.page as StoredLayout | undefined);
    if (page !== null && (!page || typeof page !== 'object')) {
      send(res, 400, { error: 'A page must be an object, or null to remove it.' });
      return true;
    }
    if (page && Object.hasOwn(body, 'expected')) {
      try {
        checkPage(schema, body.page as PageDef);
      } catch (error) {
        send(res, 400, { error: (error as Error).message });
        return true;
      }
    }
    try {
      const path = pagesPath();
      const write = pageWrites.then(async () => {
        if (Object.hasOwn(body, 'expected')) {
          const pages = await layoutsFor(connection, path);
          const latest = Object.hasOwn(pages, id) ? pages[id] : null;
          // Retrying an identical write after a lost acknowledgment is safe.
          if (isDeepStrictEqual(latest, page)) return true;
          if (!isDeepStrictEqual(latest, body.expected)) return false;
        }
        await writeLayout(connection, id, page, path);
        return true;
      });
      pageWrites = write.then(
        () => {},
        () => {},
      );
      if (!(await write)) {
        send(res, 409, { code: 'page_changed', error: 'Another editor changed or deleted this page. Your draft is still open.' });
        return true;
      }
    } catch (err) {
      send(res, 500, { error: `The pages file could not be written: ${(err as Error).message}` });
      return true;
    }
    send(res, 200, { ok: true });
    return true;
  }

  /**
   * Run one MCP tool over HTTP, for the agent console.
   *
   * Deliberately the same runTool the stdio loop uses, so the console's
   * whole claim — "this is what the agent sees" — is structural rather than
   * aspirational. Tool errors are results here as there; when `arguments`
   * omits `connection`, it defaults to the tab's resolved `connection` rather
   * than process-wide `registry.active`, so Find, Shape Check and a console
   * form left blank act on the database in front of the reader.
   */
  if (path === '/api/agent/call') {
    const name = String(body.name ?? '');
    const raw = (body.arguments ?? {}) as Record<string, unknown>;
    // The console's writes are an agent's, made in the operator's name.
    send(
      res,
      200,
      await attributeWrites({ via: 'agent' }, () =>
        runTool(registry, name, raw, { trusted, via: 'console', fallbackConnection: connection || undefined }),
      ),
    );
    return true;
  }

  /**
   * Compile without running: the SQL panel while a view is still being built.
   *
   * Separate from running it because a view that is half-finished — three
   * fields chosen, no filter typed yet — is still worth showing the statement
   * for, and because compiling is free while running is not.
   */
  if (path === '/api/view/compile') {
    const view = normaliseView(body.view);
    try {
      const compiled = compileView(schema, view, styleFor(schema));
      send(res, 200, {
        sql: { text: compiled.text, params: compiled.params },
        explain: explainView(schema, view, styleFor(schema)),
        columns: compiled.columns,
        joins: compiled.joins,
        errors: [],
      });
      return true;
    } catch (err) {
      if (err instanceof PathError) {
        refuse(res, 400, [err.message]);
        return true;
      }
      throw err;
    }
  }

  return false;
}
