import { ownedBy } from '@mistriwork/kit/client/requestIdentity.js';
import { useEffect, useRef, useState } from 'react';
import { api, currentEntry, go, quote, rowView, state, tableView, whenConnectionChanges } from '@mistriwork/kit/client/core.js';
import { ask } from '@mistriwork/kit/client/prompt.js';
import { sessionIdentity, subscribeSessionIdentity } from '@mistriwork/kit/client/sessionIdentity.js';
import { primaryKey, type DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import { describe, idFor, keyFor, links, queryPrefix, route, validValue, type RecordEntry, type Step } from '../walk.js';
import { formatRelationConfigSnippet } from '../../shared/relations.js';
import { say } from '../copy/workbench/components/Walk.js';
import { Frame } from './ViewLibrary.js';
import './Walk.css';

const confirmed = new Set<string>();
let catalog: DatabaseSchema | undefined;
whenConnectionChanges(() => confirmed.clear());
subscribeSessionIdentity(() => confirmed.clear());

type Row = Record<string, unknown>;
type Props = {
  entry: RecordEntry;
  schema: DatabaseSchema;
  connection: string;
  current: () => boolean;
  onDone: (next?: () => void) => void;
};
export async function openWalk(entry: RecordEntry) {
  const connection = state.activeConnection,
    schema = state.schema,
    owner = sessionIdentity();
  const conn = state.connections?.find((c: { id: string }) => c.id === connection);
  if (
    !schema ||
    !connection ||
    entry?.kind !== 'row' ||
    !conn ||
    conn.rows === false ||
    ('redactsRows' in conn && conn.redactsRows) ||
    conn.hidesColumns
  )
    return;
  const current = () =>
    entry === currentEntry() && schema === state.schema && connection === state.activeConnection && sessionIdentity() === owner;
  if (!current()) return;
  if (catalog !== schema) {
    confirmed.clear();
    catalog = schema;
  }
  const next = await ask(Walk, { entry, schema, connection, current });
  if (current()) next?.();
}

function Walk({ entry, schema, connection, current, onDone }: Props) {
  const [edges] = useState(() => links(schema));
  const [saved, setSaved] = useState(() => new Set(confirmed));
  const [result, setResult] = useState<{ step: Step; keys: Row[] }>();
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [field, setField] = useState('');
  const [query, setQuery] = useState('');
  const [sql, setSql] = useState('');
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  const { hops, ambiguous } = route(state.stack, edges, saved);
  const path = hops.map(describe).join('\n');
  const candidates = edges.filter((s) => s.from === entry.table && (!s.temporary || !s.reverse || saved.has(idFor(s))));
  const prefix = !ambiguous && queryPrefix(hops);
  const columns = schema.tables.find((t) => t.id === entry.table)?.columns.filter((c) => /^[a-z_]\w*$/i.test(c.name)) ?? [];
  const run = async (read: (signal: AbortSignal) => Promise<void>) => {
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setNotice('');
    setResult(undefined);
    setSql('');
    try {
      if (current()) await read(controller.signal);
    } catch {
      if (!controller.signal.aborted) setNotice(say('unavailable'));
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  };
  const lookup = async (table: string, columns: string[], pairs: [string, unknown][], limit: number, signal: AbortSignal) => {
    if (!pairs.length || !columns.length || !current()) throw Error();
    const filter = {
      groups: [
        pairs.map(([column, value]) => {
          if (!validValue(value)) throw Error();
          return { column, op: '=' as const, value };
        }),
      ],
    };
    const data = await api('/api/query', { ...ownedBy(connection), table, columns, filter, limit }, signal);
    if (!current() || signal.aborted || !('rows' in data) || !Array.isArray(data.rows)) throw Error();
    return data.rows as Row[];
  };
  const own = async (fields: string[], signal: AbortSignal) => {
    const key = keyFor(schema, entry.table, entry.key);
    if (!key) throw Error();
    const rows = await lookup(entry.table, fields, Object.entries(key), 2, signal);
    if (rows.length !== 1) throw Error();
    return rows[0];
  };
  const preview = (step: Step) =>
    run(async (signal) => {
      const row = await own(step.fields, signal);
      if (step.fields.some((f) => row[f] === null)) {
        setNotice(say('missing'));
        return;
      }
      const target = schema.tables.find((t) => t.id === step.to)!;
      const rows = await lookup(
        step.to,
        primaryKey(target),
        step.matches.map((f, i) => [f, row[step.fields[i]]]),
        step.reverse ? 20 : 2,
        signal,
      );
      if (!rows.length) {
        setNotice(say('empty'));
        return;
      }
      if (!step.reverse && rows.length !== 1) {
        setNotice(say('duplicate'));
        return;
      }
      const keys = rows.map((r) => {
        const key = keyFor(schema, step.to, r);
        if (!key) throw Error();
        return key;
      });
      setResult({ step, keys });
    });
  const toggle = (step: Step) => {
    if (!current()) return;
    const id = idFor(step);
    if (confirmed.has(id)) {
      confirmed.delete(id);
      setResult(undefined);
    } else if (result?.step === step && !step.reverse && result.keys.length === 1) confirmed.add(id);
    setSaved(new Set(confirmed));
  };
  const similar = (name: string) => {
    setField(name);
    setQuery('');
    setSql('');
    if (!prefix || !name) return;
    void run(async (signal) => {
      const value = (await own([name], signal))[name];
      if (value === null) {
        setQuery(prefix + name + ' is empty');
        return;
      }
      if (!validValue(value) || /[\r\n]/.test(String(value))) throw Error();
      setQuery(prefix + name + ' = ' + quote(value));
    });
  };
  return (
    <Frame title={say('title')} onDone={onDone}>
      <div className="tw-walk">
        {ambiguous && <p className="note">{say('ambiguous')}</p>}
        {path && (
          <section>
            <h3>{say('path')}</h3>
            <pre>{path}</pre>
            <button
              className="ghost"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(path);
                  setNotice(say('copied'));
                } catch {
                  setNotice(say('noCopy'));
                }
              }}
            >
              {say('copy')}
            </button>
            {prefix ? (
              <div className="tw-start">
                <strong>{say('similar')}</strong>
                <label>
                  {say('field')}
                  <select value={field} disabled={busy} onChange={(e) => similar(e.target.value)}>
                    <option value="">{say('choose')}</option>
                    {columns.map((c) => (
                      <option key={c.name}>{c.name}</option>
                    ))}
                  </select>
                </label>
                {field !== '' && (
                  <>
                    <button
                      className="ghost"
                      onClick={() =>
                        onDone(
                          () =>
                            void import('./Investigations.js').then((m) =>
                              m.openTools({
                                initial: {
                                  base: hops[0].from,
                                  path: [...hops.map((h) => h.fields[0]), field].join('.'),
                                  op: '=',
                                  columns: [],
                                  order: [],
                                  limit: 20,
                                },
                              }),
                            ),
                        )
                      }
                    >
                      {say('reuse')}
                    </button>
                    <input
                      className="tw-query"
                      disabled={busy}
                      aria-label={say('query')}
                      value={query}
                      onChange={(e) => {
                        setQuery(e.target.value);
                        setSql('');
                      }}
                    />
                    <button
                      disabled={busy || !query.trim()}
                      onClick={() =>
                        void run(async (signal) => {
                          const data = await api('/api/run', { ...ownedBy(connection), q: query, limit: 5, count: 'none' }, signal);
                          if (!current() || signal.aborted) return;
                          if (!('table' in data) || !data.explain || data.errors?.length || data.table !== hops[0].from) {
                            setNotice(say('previewError'));
                            return;
                          }
                          setSql(data.explain);
                        })
                      }
                    >
                      {say('sql')}
                    </button>
                    {sql && (
                      <>
                        <pre>{sql}</pre>
                        <button className="primary" onClick={() => onDone(() => go(tableView(hops[0].from, query)))}>
                          {say('run')}
                        </button>
                      </>
                    )}
                  </>
                )}
              </div>
            ) : (
              <p>{say('unsupported')}</p>
            )}
          </section>
        )}
        <p role="status">{busy ? say('loading') : notice}</p>
        <p className="note">{candidates.length ? say('opening') : say('none')}</p>
        {candidates.map((step, i) => {
          const enabled = !step.temporary || saved.has(idFor(step));
          return (
            <section key={i}>
              <small>
                {step.temporary ? (enabled ? say('temporary') : say('possible')) : step.reverse ? say('reverse') : say('forward')}
              </small>
              <code>{describe(step)}</code>
              <div className="tw-walk-actions">
                <button disabled={busy} onClick={() => void preview(step)}>
                  {enabled ? say('follow') : say('preview')}
                </button>
                {step.temporary && (
                  <button
                    className="ghost"
                    disabled={busy}
                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(formatRelationConfigSnippet(step));
                        setNotice(say('configCopied'));
                      } catch {
                        setNotice(say('noCopy'));
                      }
                    }}
                  >
                    {say('copyConfig')}
                  </button>
                )}
                {enabled && step.temporary && (
                  <button className="ghost" disabled={busy} onClick={() => toggle(step)}>
                    {say('remove')}
                  </button>
                )}
              </div>
              {result?.step === step && (
                <div className="tw-walk-actions">
                  {step.reverse && <small>{say('limited')}</small>}
                  {result.keys.map((key) => {
                    const label = Object.entries(key)
                      .map(([f, v]) => f + ' = ' + v)
                      .join(' · ');
                    return enabled ? (
                      <button
                        key={label}
                        className="primary"
                        onClick={() => onDone(() => go({ ...rowView(step.to, key, undefined), walkStep: JSON.stringify(step) }))}
                      >
                        {step.to} · {label}
                      </button>
                    ) : (
                      <code key={label}>
                        {step.to} · {label}
                      </code>
                    );
                  })}
                  {!enabled && (
                    <button className="primary" onClick={() => toggle(step)}>
                      {say('confirm')}
                    </button>
                  )}
                </div>
              )}
            </section>
          );
        })}
      </div>
    </Frame>
  );
}
