import { useEffect, useRef, useState } from 'react';
import { Modal, type ModalHandle } from '@mistriwork/ui/Modal.js';
import { api, currentEntry, go, pageView, rowView, state, tableView, toast, whenConnectionChanges } from '@mistriwork/kit/client/core.js';
import { sessionIdentity, subscribeSessionIdentity } from '@mistriwork/kit/client/sessionIdentity.js';
import { pagesFor, recordPageId } from '@mistriwork/kit/client/page.js';
import { ask } from '@mistriwork/kit/client/prompt.js';
import { ownedBy } from '@mistriwork/kit/client/requestIdentity.js';
import type { DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import type { PageDef } from '@mistriwork/engine/shared/page.js';
import type { CompiledColumn, ViewDef } from '@mistriwork/engine/shared/view.js';
import { viewToTextWithSchema } from '@mistriwork/engine/shared/viewtext.js';
import { INVOICE_VIEW, CUSTOMER_REVIEW } from '../../shared/demo.js';
import { isSampleConnection } from '../sampleWalk.js';
import { personalViews } from '../viewLibrary.js';
import { drillPlan, targetKey } from '../viewTargets.js';
import { say } from '../copy/workbench/components/ViewLibrary.js';
import './ViewLibrary.css';

type Done = (next?: () => void) => void;
type Props = { connection: string; schema: DatabaseSchema; onDone: Done };
type SourceView = ViewDef & { source?: string; error?: string };

async function show(view?: ViewDef, beforeFollow?: () => void) {
  const connection = state.activeConnection;
  const schema = state.schema;
  const owner = sessionIdentity();
  if (!connection || !schema) return;
  const next = await ask(view ? Results : Library, { connection, schema, view });
  if (next && state.activeConnection === connection && schema === state.schema && owner === sessionIdentity()) {
    beforeFollow?.();
    next();
  }
}
export const openLibrary = () => show();
export const browseResults = (view: ViewDef, beforeFollow: () => void) => show(view, beforeFollow);

export function Frame({ title, children, onDone }: { title: string; children: React.ReactNode; onDone: Done }) {
  const modal = useRef<ModalHandle>(null);
  useEffect(() => {
    const close = () => modal.current?.close();
    const off = whenConnectionChanges(close);
    const retire = subscribeSessionIdentity(close);
    return () => {
      off?.();
      retire();
    };
  }, []);
  return (
    // The kit also listens for Escape on document to leave the composer.
    // Consume it at the dialog boundary, including events from its portal.
    <div
      className="host-contents"
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
        event.stopPropagation();
        if (!event.defaultPrevented) modal.current?.close();
      }}
    >
      <Modal ref={modal} className="tw-library" ariaLabel={title} size="xl" onClose={() => onDone()}>
        <header>
          <h2>{title}</h2>
          <button type="button" className="ghost" aria-label={say('close')} onClick={() => modal.current?.close()}>
            ×
          </button>
        </header>
        {children}
      </Modal>
    </div>
  );
}

function Library({ connection, schema, onDone }: Props) {
  const [base, setBase] = useState(currentEntry()?.table ?? schema.tables.find((t) => !t.isView)?.id ?? schema.tables[0]?.id);
  const [filter, setFilter] = useState('');
  const [pages, setPages] = useState<PageDef[]>([]);
  const [config, setConfig] = useState<SourceView[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const local = personalViews(connection);
  const matches = (item: { name: string; base: string }) =>
    (item.name + ' ' + item.base).toLowerCase().includes(filter.trim().toLowerCase());
  useEffect(() => {
    let live = true;
    Promise.all([pagesFor(undefined), api('/api/views')])
      .then(([definitions, data]) => {
        if (!live) return;
        setPages(definitions);
        setConfig(data.views ?? []);
      })
      .catch((err) => {
        if (live) setError(err.message);
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, []);
  const sample = isSampleConnection();
  const exampleView = sample && config.find((v) => v.id === INVOICE_VIEW && !v.error);
  const examplePage = sample && pages.find((p) => p.id === CUSTOMER_REVIEW && !p.error);
  const views: SourceView[] = [...local.views, ...config]
    .filter((v) => v !== exampleView && matches(v))
    .sort((a, b) => Number(local.pinned.includes(b.id)) - Number(local.pinned.includes(a.id)));
  const filtered = pages.filter((p) => p !== examplePage && matches(p));
  const showView = exampleView && matches(exampleView);
  const showPage = examplePage && matches(examplePage);
  const open = (pageId: string, table: string) =>
    onDone(() => {
      const entry = currentEntry();
      go(pageView(pageId, table, entry?.table === table ? entry.key : undefined));
    });
  return (
    <Frame title={say('library')} onDone={onDone}>
      {(showView || showPage) && (
        <section className="tw-examples" aria-label={say('examples')}>
          {showView && (
            <button className="ghost tw-place" onClick={() => onDone(() => go(tableView('invoice', 'invoice', 'view:' + INVOICE_VIEW)))}>
              <small>{say('exampleView')}</small>
              <strong>{exampleView.name}</strong>
              <span>{say('viewHint')}</span>
            </button>
          )}
          {showPage && (
            <button
              className="ghost tw-place"
              onClick={() => onDone(() => go(pageView(CUSTOMER_REVIEW, 'customer', { id: 1 }, say('sampleAccount'))))}
            >
              <small>{say('examplePage')}</small>
              <strong>{examplePage.name}</strong>
              <span>{say('pageHint')}</span>
            </button>
          )}
        </section>
      )}
      <div className="tw-start">
        <button
          className="ghost"
          disabled={loading}
          onClick={() => onDone(() => void import('./Investigations.js').then((m) => m.openTools({ views: [...local.views, ...config] })))}
        >
          {say('investigate')}
        </button>
        <button
          className="ghost"
          disabled={loading}
          onClick={() => onDone(() => void import('./Investigations.js').then((m) => m.openTools({ pages })))}
        >
          {say('templates')}
        </button>
        <label>
          {say('base')}
          <select value={base} onChange={(e) => setBase(e.target.value)}>
            {schema.tables.map((t) => (
              <option value={t.id} key={t.id}>
                {t.id}
              </option>
            ))}
          </select>
        </label>
        <button disabled={!base} onClick={() => onDone(() => go(tableView(base, base, 'view')))}>
          {say('compose')}
        </button>
        <button
          className="ghost"
          disabled={!base}
          onClick={() => onDone(() => void import('../pagebuilder.js').then((m) => m.newPage(base)))}
        >
          {say('page')}
        </button>
        <button className="ghost" disabled={!base} onClick={() => open('suggested:' + base, base)}>
          {say('suggested')}
        </button>
      </div>
      <input
        type="search"
        value={filter}
        placeholder={say('search')}
        aria-label={say('search')}
        onChange={(e) => setFilter(e.target.value)}
      />
      {error && <p role="alert">{error}</p>}
      {(!(showView || showPage) || views.length > 0 || filtered.length > 0) && (
        <div className="tw-shelves">
          <section>
            <h3>
              {say('views')} · {views.length}
            </h3>
            {!views.length && !loading && <p>{filter ? say('noViews') : say('empty')}</p>}
            {views.map((view) => (
              <button
                key={view.id}
                className="ghost tw-place"
                disabled={!!view.error || !schema.tables.some((t) => t.id === view.base)}
                title={view.error}
                onClick={() => onDone(() => go(tableView(view.base, view.base, 'view:' + view.id)))}
              >
                <strong>
                  {local.pinned.includes(view.id) ? '★ ' : ''}
                  {view.name}
                </strong>
                <span>
                  {view.base} · {view.source === 'config' ? say('config') : say('personal')}
                </span>
                {view.error && <span>{view.error}</span>}
              </button>
            ))}
          </section>
          <section>
            <h3>
              {say('pages')} · {filtered.length}
            </h3>
            {!filtered.length && !loading && <p>{filter ? say('noPages') : say('emptyPages')}</p>}
            {filtered.map((page) => (
              <button className="ghost tw-place" key={page.id} onClick={() => open(page.id, page.base)}>
                <strong>{page.name}</strong>
                <span>
                  {page.base} · {page.source === 'saved' ? say('shared') : say('config')}
                </span>
              </button>
            ))}
          </section>
        </div>
      )}
    </Frame>
  );
}

type Data = { resolved: CompiledColumn[]; rows: Record<string, unknown>[]; errors?: { message: string }[] };
function Results({ schema, connection, onDone, view }: Props & { view: ViewDef }) {
  const [plan] = useState(() => drillPlan(schema, view));
  const [data, setData] = useState<Data>();
  const [error, setError] = useState('');
  const owner = useRef(sessionIdentity());
  useEffect(() => {
    const cancel = new AbortController();
    api('/api/view/run', { ...ownedBy(connection), text: viewToTextWithSchema(schema, plan.view), limit: view.limit }, cancel.signal)
      .then((result) => {
        if (cancel.signal.aborted) return;
        if ('errors' in result && result.errors?.length) setError(result.errors.map((e) => e.message).join(' '));
        else if ('joins' in result) setData(result);
        else setError(say('invalid'));
      })
      .catch((err) => {
        if (!cancel.signal.aborted) setError(err.message);
      });
    return () => cancel.abort();
  }, [connection, plan, schema, view]);
  const visible = data?.resolved.filter((col) => col.aggregate || !plan.extras.includes(col.path)) ?? [];
  const open = async (table: string, key: Record<string, string | number>, asPage: boolean) => {
    try {
      const label = Object.values(key).join(' · ');
      const entry = asPage ? pageView(await recordPageId(table), table, key, label) : rowView(table, key, label);
      if (owner.current === sessionIdentity() && state.activeConnection === connection && schema === state.schema) onDone(() => go(entry));
    } catch (err) {
      toast(String(err), 'error');
    }
  };
  return (
    <Frame title={say('results', { name: view.name || view.base })} onDone={onDone}>
      {error ? (
        <p role="alert">{error}</p>
      ) : !data ? (
        <p role="status">{say('loadingResults')}</p>
      ) : !data.rows.length ? (
        <p>{say('noRows')}</p>
      ) : (
        <>
          <p>{say('rowHint')}</p>
          <div className="tw-results" tabIndex={0}>
            <table>
              <thead>
                <tr>
                  <th>{say('openTarget')}</th>
                  {visible.map((c) => (
                    <th key={c.name}>{c.name}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {data.rows.map((row, index) => {
                  const targets = plan.targets.flatMap((t) => {
                    const key = targetKey(t, data.resolved, row);
                    if (!key) return [];
                    const multiple = plan.targets.some((other) => other !== t && other.table === t.table);
                    const action = t.via ? say('relatedPage', { table: t.table }) + (multiple ? ' · ' + t.via : '') : say('openPage');
                    const rowAction = (label: string) => say('rowAction', { label, number: index + 1 });
                    return (
                      <span key={t.via}>
                        {!t.via && (
                          <button
                            className="ghost"
                            aria-label={rowAction(say('openRecord'))}
                            onClick={() => void open(t.table, key, false)}
                          >
                            {say('openRecord')}
                          </button>
                        )}
                        <button className="ghost" aria-label={rowAction(action)} onClick={() => void open(t.table, key, true)}>
                          {action}
                        </button>
                      </span>
                    );
                  });
                  return (
                    <tr key={index}>
                      <td>{targets.length ? targets : say('noKey')}</td>
                      {visible.map((c) => (
                        <td key={c.name} data-label={c.name}>
                          {String(row[c.name] ?? '—')}
                        </td>
                      ))}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}
    </Frame>
  );
}
