import { useEffect, useMemo, useRef, useState } from 'react';
import { api, currentEntry, go, loadJson, pageView, saveJson, state, tableView } from '@mistriwork/kit/client/core.js';
import { sessionIdentity } from '@mistriwork/kit/client/sessionIdentity.js';
import { ask } from '@mistriwork/kit/client/prompt.js';
import { ownedBy } from '@mistriwork/kit/client/requestIdentity.js';
import { parsePagesConfig, pageConfig, type PageDef } from '@mistriwork/engine/shared/page.js';
import type { DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import type { ViewDef } from '@mistriwork/engine/shared/view.js';
import {
  bind,
  bindValues,
  chainedRelated,
  extractStepValues,
  fieldFor,
  formatInvestigationConfigSnippet,
  fromView,
  related,
  singleRead,
  statement,
  type Investigation,
  type Read,
} from '../investigations.js';
import { customerTemplate } from '../../shared/customerTemplate.js';
import './Walk.css';
import { Frame } from './ViewLibrary.js';
import { say } from '../copy/workbench/components/Investigations.js';

type Props = {
  connection: string;
  schema: DatabaseSchema;
  current: () => boolean;
  onDone: (next?: () => void) => void;
  initial?: Read;
  views?: ViewDef[];
  pages?: PageDef[];
};
export async function openTools(options: Pick<Props, 'initial' | 'views' | 'pages'>) {
  const connection = state.activeConnection,
    schema = state.schema,
    owner = sessionIdentity();
  if (!schema || !connection) return;
  const current = () => state.activeConnection === connection && state.schema === schema && sessionIdentity() === owner;
  const next = await ask(options.pages ? Templates : Investigator, { connection, schema, current, ...options });
  if (current()) next?.();
}

function Templates({ pages = [], connection, onDone, current }: Props) {
  const [index, setIndex] = useState(0);
  const [text, setText] = useState('');
  const [problem, setProblem] = useState('');
  const [checking, setChecking] = useState(false);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  const choices = [customerTemplate, ...pages];
  let page: PageDef | undefined,
    error = '';
  try {
    const input = index < 0 ? JSON.parse(text) : { pages: [pageConfig(choices[index])] };
    if (input.pages?.length !== 1) throw Error();
    const [parsed] = parsePagesConfig(input, say('template'));
    page = { ...parsed, source: 'config', connection };
    error = page.error ?? '';
  } catch {
    error = say('invalidPage');
  }
  const start = async (copy: PageDef) => {
    const controller = new AbortController();
    pending.current = controller;
    setChecking(true);
    setProblem('');
    try {
      await api('/api/pages/check-template', { ...ownedBy(connection), page: pageConfig(copy) }, controller.signal);
      const { openBuilder } = await import('../pagebuilder.js');
      if (current() && !controller.signal.aborted)
        onDone(() => void openBuilder(copy, { onSaved: (saved: PageDef) => go(pageView(saved.id, saved.base)) }));
    } catch (err) {
      if (!controller.signal.aborted) {
        setChecking(false);
        setProblem((err as Error).message);
      }
    }
  };
  return (
    <Frame title={say('template')} onDone={onDone}>
      <p>{say('templateHint')}</p>
      <div className="tw-start">
        <label>
          {say('pickPage')}
          <select
            disabled={checking}
            value={index}
            onChange={(e) => {
              setProblem('');
              setIndex(+e.target.value);
            }}
          >
            {choices.map((p, i) => (
              <option key={i} value={i}>
                {i === 0 ? say('example') : p.name}
              </option>
            ))}
            <option value={-1}>{say('pasteOption')}</option>
          </select>
        </label>
      </div>
      {index < 0 && (
        <textarea
          className="tw-paste"
          rows={6}
          aria-label={say('paste')}
          disabled={checking}
          value={text}
          onChange={(e) => {
            setProblem('');
            setText(e.target.value);
          }}
        />
      )}
      {error ? (
        <p role="alert">{error}</p>
      ) : (
        page && (
          <div className="tw-walk">
            <strong>
              {connection} · {page.base}
            </strong>
            <ul>
              {page.sections.map((s, i) => (
                <li key={i}>
                  {s.title ?? s.kind} · {s.kind}
                </li>
              ))}
            </ul>
          </div>
        )
      )}
      {problem && <p role="alert">{problem}</p>}
      <button className="primary" disabled={checking || !page || !!error} onClick={() => page && void start(page)}>
        {say('edit')}
      </button>
    </Frame>
  );
}

const storageKey = (id: string) => 'tablewalk.investigations.v1.' + id;
function readSaved(connection: string): Investigation[] {
  const data = loadJson(storageKey(connection), []);
  return Array.isArray(data)
    ? data.filter(
        (c) =>
          typeof c?.name === 'string' &&
          typeof c.parameter === 'string' &&
          Array.isArray(c.reads) &&
          c.reads.length > 0 &&
          c.reads.length <= 6 &&
          c.reads.every(
            (r: Read) =>
              typeof r?.base === 'string' &&
              typeof r.path === 'string' &&
              typeof r.op === 'string' &&
              Array.isArray(r.columns) &&
              r.columns.every((x) => typeof x === 'string') &&
              Array.isArray(r.order) &&
              r.order.every((x) => typeof x === 'string'),
          ),
      )
    : [];
}
type Answer = { q: string; table: string; rows: Record<string, unknown>[]; columns: string[]; skipped?: string };
function Investigator({ schema, connection, initial, views = [], current, onDone }: Props) {
  const conn = state.connections?.find((c) => c.id === connection);
  const allowed = Boolean(conn && conn.rows !== false);
  const tables = schema.tables.filter((t) => t.columns.length && !t.isView);
  const first = (base: string) => {
    const fields = tables.find((t) => t.id === base)?.columns ?? [];
    return singleRead(base, (fields.find((c) => c.primaryKey) ?? fields[0])?.name ?? '');
  };
  const start = first(tables.find((t) => t.id === currentEntry()?.table)?.id ?? tables[0]?.id ?? '');
  const [saved, setSaved] = useState(() => readSaved(connection));
  const [committed, setCommitted] = useState<Investigation[]>([]);
  const [reads, setReads] = useState([initial ?? start]);
  const [selected, setSelected] = useState('');
  const [selectedSource, setSelectedSource] = useState<'browser' | 'config' | ''>('');
  const [name, setName] = useState('');
  const [param, setParam] = useState('input');
  const [input, setInput] = useState('');
  const [include, setInclude] = useState(false);
  const [answers, setAnswers] = useState<Answer[]>([]);
  const [message, setMessage] = useState('');
  const [running, setRunning] = useState(false);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  useEffect(() => {
    const ctrl = new AbortController();
    void api('/api/investigations', { ...ownedBy(connection) }, ctrl.signal)
      .then((res) => {
        if (ctrl.signal.aborted || !current()) return;
        const list = Array.isArray(res?.investigations) ? (res.investigations as Investigation[]) : [];
        setCommitted(list.map((inv) => ({ ...inv, source: 'config' as const })));
      })
      .catch(() => {});
    return () => ctrl.abort();
  }, [connection]);

  const root = reads[0];
  const fields = tables.find((t) => t.id === root.base)?.columns ?? [];
  const next = useMemo(
    () => related(schema, reads.at(-1)!).filter((r) => !reads.some((s) => !s.fromStep && r.base === s.base && r.path === s.path)),
    [schema, reads],
  );
  const chainedNext = useMemo(() => {
    const lastIdx = reads.length - 1;
    return chainedRelated(schema, reads[lastIdx].base, lastIdx).filter(
      (r) =>
        !reads.some(
          (s) =>
            s.fromStep?.step === r.fromStep?.step && s.fromStep?.column === r.fromStep?.column && s.base === r.base && s.path === r.path,
        ),
    );
  }, [schema, reads]);
  const sources = views.flatMap((v) => {
    const read = fromView(v);
    return read ? [{ read, label: v.name }] : [];
  });
  const queries = reads.map((r) => (r.fromStep ? (fieldFor(schema, r.base, r.path) ? '__chained__' : undefined) : bind(schema, r, input)));
  const invalid = queries.findIndex((q) => !q);
  const placeholder = /^[a-z_]\w*$/i.test(param) ? param : 'input';
  const brief = reads
    .map((r, i) => {
      const q = r.fromStep
        ? statement(r, '<step ' + (r.fromStep.step + 1) + '.' + r.fromStep.column + '>')
        : include && queries[i]
          ? queries[i]
          : statement(r, '<' + placeholder + ' (' + (fieldFor(schema, r.base, r.path)?.type ?? '?') + ')>');
      return JSON.stringify({ tool: 'query', args: { q } });
    })
    .join('\n');
  const reset = () => {
    pending.current?.abort();
    setRunning(false);
    setMessage('');
    setAnswers([]);
    setInclude(false);
    setInput('');
  };
  function change(steps: Read[], item?: Investigation, src: 'browser' | 'config' | '' = '') {
    reset();
    setReads(steps);
    setSelected(item ? (src === 'config' ? `config:${item.name}` : item.name) : '');
    setSelectedSource(item ? src : '');
    setName(item?.name ?? '');
    setParam(item?.parameter ?? 'input');
  }
  function persist(remove = false) {
    if (!current()) return;
    const latest = readSaved(connection);
    if (remove && JSON.stringify(latest.find((c) => c.name === selected)) !== JSON.stringify(saved.find((c) => c.name === selected))) {
      setMessage(say('failure'));
      return;
    }
    if (!remove && (!name.trim() || param !== placeholder || latest.some((c) => c.name === name.trim()))) {
      setMessage(say('badName'));
      return;
    }
    const list = remove ? latest.filter((c) => c.name !== selected) : [...latest, { name: name.trim(), parameter: param, reads }];
    if (!saveJson(storageKey(connection), list)) {
      setMessage(say('failure'));
      return;
    }
    setSaved(list);
    if (remove) change([start]);
    else {
      setSelected(name.trim());
      setSelectedSource('browser');
      setMessage(say('saved'));
    }
  }
  async function run() {
    if (!allowed || invalid >= 0 || !current()) return;
    pending.current?.abort();
    const cancel = new AbortController();
    pending.current = cancel;
    setRunning(true);
    setAnswers([]);
    const collected: Answer[] = [];
    for (const [i, read] of reads.entries()) {
      if (!current() || cancel.signal.aborted) return;
      setMessage(say('running', { step: i + 1 }));
      try {
        let q: string | undefined;
        if (read.fromStep) {
          const prior = collected[read.fromStep.step];
          const vals = prior ? extractStepValues(prior.rows, read.fromStep.column) : [];
          q = bindValues(schema, read, vals);
          if (!q) {
            const skippedAnswer: Answer = {
              q: '',
              table: read.base,
              columns: [],
              rows: [],
              skipped: say('skipped', { step: read.fromStep.step + 1, column: read.fromStep.column }),
            };
            collected.push(skippedAnswer);
            setAnswers((prev) => [...prev, skippedAnswer]);
            continue;
          }
        } else {
          q = queries[i];
        }
        if (!q) throw Error();
        const data = await api('/api/run', { ...ownedBy(connection), q, limit: read.limit, count: 'none' }, cancel.signal);
        if (!current() || cancel.signal.aborted) return;
        if (!('table' in data) || !data.rows || !data.columns || data.table !== read.base || data.errors?.length) throw Error();
        const answer: Answer = { q, table: read.base, columns: data.columns, rows: data.rows };
        collected.push(answer);
        setAnswers((prev) => [...prev, answer]);
      } catch {
        if (!cancel.signal.aborted) {
          setMessage(say('stopped', { step: i + 1 }));
          setRunning(false);
        }
        return;
      }
    }
    setRunning(false);
    setMessage('');
  }
  return (
    <Frame title={say('title')} onDone={onDone}>
      {!allowed ? (
        <p>{say('denied')}</p>
      ) : (
        <div className="tw-walk">
          <div className="tw-start">
            <label>
              {say('library')}
              <select
                disabled={running}
                value={selected}
                onChange={(e) => {
                  const val = e.target.value;
                  if (val.startsWith('config:')) {
                    const item = committed.find((c) => `config:${c.name}` === val);
                    change(item?.reads ?? [start], item, item ? 'config' : '');
                  } else {
                    const item = saved.find((c) => c.name === val);
                    change(item?.reads ?? [start], item, item ? 'browser' : '');
                  }
                }}
              >
                <option value="">{say('newRead')}</option>
                {committed.length > 0 && (
                  <optgroup label={say('configGroup')}>
                    {committed.map((c) => (
                      <option key={`config:${c.name}`} value={`config:${c.name}`}>
                        {c.name}
                      </option>
                    ))}
                  </optgroup>
                )}
                {committed.length > 0 ? (
                  <optgroup label={say('browserGroup')}>
                    {saved.map((c) => (
                      <option key={c.name} value={c.name}>
                        {c.name}
                      </option>
                    ))}
                  </optgroup>
                ) : (
                  saved.map((c) => (
                    <option key={c.name} value={c.name}>
                      {c.name}
                    </option>
                  ))
                )}
              </select>
            </label>
            {selected && selectedSource === 'browser' && (
              <button className="ghost" disabled={running} onClick={() => persist(true)}>
                {say('remove')}
              </button>
            )}
          </div>
          <p>{say('hint')}</p>
          {sources.length > 0 && (
            <label>
              {say('view')}{' '}
              <select value="" disabled={running} onChange={(e) => change([sources[+e.target.value].read])}>
                <option disabled value="">
                  {say('none')}
                </option>
                {sources.map((s, i) => (
                  <option key={i} value={i}>
                    {s.label}
                  </option>
                ))}
              </select>
            </label>
          )}
          <div className="tw-start">
            <label>
              {say('base')}
              <select disabled={running} value={root.base} onChange={(e) => change([first(e.target.value)])}>
                {tables.map((t) => (
                  <option key={t.id}>{t.id}</option>
                ))}
              </select>
            </label>
            <label>
              {say('column')}
              <select disabled={running} value={root.path} onChange={(e) => change([{ ...root, path: e.target.value }])}>
                {!fields.some((c) => c.name === root.path) && <option>{root.path}</option>}
                {fields.map((c) => (
                  <option key={c.name}>{c.name}</option>
                ))}
              </select>
            </label>
          </div>
          <section>
            <h3>
              {say('review')} · {connection}
            </h3>
            {reads.map((r, i) => (
              <code key={i}>
                {i + 1}.{' '}
                {r.fromStep
                  ? `${statement(r, '{{step' + (r.fromStep.step + 1) + '.' + r.fromStep.column + '}}')} (${say('chainedTag', { step: r.fromStep.step + 1, column: r.fromStep.column })})`
                  : (queries[i] ?? statement(r, '{{' + placeholder + '}}'))}
              </code>
            ))}
            <div className="tw-walk-actions">
              {next.length > 0 && reads.length < 6 && (
                <label>
                  {say('add')}{' '}
                  <select
                    value=""
                    disabled={running}
                    onChange={(e) => {
                      reset();
                      setSelected('');
                      setSelectedSource('');
                      setReads([...reads, next[+e.target.value]]);
                    }}
                  >
                    <option disabled value="">
                      +
                    </option>
                    {next.map((r, i) => (
                      <option value={i} key={i}>
                        {r.base} · {r.path}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {chainedNext.length > 0 && reads.length < 6 && (
                <label>
                  {say('chain')}{' '}
                  <select
                    value=""
                    disabled={running}
                    onChange={(e) => {
                      reset();
                      setSelected('');
                      setSelectedSource('');
                      setReads([...reads, chainedNext[+e.target.value]]);
                    }}
                  >
                    <option disabled value="">
                      +
                    </option>
                    {chainedNext.map((r, i) => (
                      <option value={i} key={i}>
                        {say('chainedOption', {
                          table: r.base,
                          path: r.path,
                          step: (r.fromStep?.step ?? 0) + 1,
                          column: r.fromStep?.column ?? '',
                        })}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {reads.length > 1 && (
                <button
                  className="ghost"
                  disabled={running}
                  onClick={() => {
                    reset();
                    setSelected('');
                    setSelectedSource('');
                    setReads(reads.slice(0, -1));
                  }}
                >
                  {say('drop')}
                </button>
              )}
            </div>
          </section>
          <div className="tw-start">
            <label>
              {say('name')}
              <input value={name} onChange={(e) => setName(e.target.value)} />
            </label>
            <label>
              {say('parameter')}
              <input value={param} onChange={(e) => setParam(e.target.value)} />
            </label>
            <button disabled={running || !name.trim()} onClick={() => persist()}>
              {say('save')}
            </button>
            <button
              className="ghost"
              disabled={running}
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(
                    formatInvestigationConfigSnippet({ name: name.trim() || 'Investigation', parameter: placeholder, reads }),
                  );
                  setMessage(say('configCopied'));
                } catch {
                  setMessage(say('copyError'));
                }
              }}
            >
              {say('copyConfig')}
            </button>
          </div>
          <p className="note">{say('scope')}</p>
          <div className="tw-start">
            <label>
              {say('value')}
              <input
                value={input}
                autoComplete="off"
                onChange={(e) => {
                  reset();
                  setInput(e.target.value);
                }}
              />
            </label>
            {running ? (
              <button onClick={reset}>{say('cancel')}</button>
            ) : (
              <button className="primary" disabled={invalid >= 0} onClick={() => void run()}>
                {say('run')}
              </button>
            )}
            {input && !running && (
              <button className="ghost" onClick={reset}>
                {say('reset')}
              </button>
            )}
          </div>
          <p role="status">{input && invalid >= 0 ? say('invalid', { step: invalid + 1 }) : message}</p>
          {answers.map((a, i) => (
            <section key={i}>
              <div className="tw-walk-actions">
                <h3>
                  {a.table} · {a.rows.length}
                </h3>
                {a.q && <button onClick={() => onDone(() => go(tableView(a.table, a.q)))}>{say('result')}</button>}
              </div>
              {a.skipped ? (
                <p>{a.skipped}</p>
              ) : !a.rows.length ? (
                <p>{say('empty')}</p>
              ) : (
                <div className="tw-results">
                  <table>
                    <thead>
                      <tr>
                        {a.columns.map((c) => (
                          <th key={c}>{c}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {a.rows.map((r, j) => (
                        <tr key={j}>
                          {a.columns.map((c) => (
                            <td key={c}>{String(r[c] ?? '—')}</td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          ))}
          <details>
            <summary>{say('brief')}</summary>
            <p>{say('briefHint')}</p>
            {invalid < 0 && (
              <label>
                <input type="checkbox" checked={include} onChange={(e) => setInclude(e.target.checked)} />
                {say('include')}
              </label>
            )}
            <pre>{brief}</pre>
            <button
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(brief);
                  setMessage(say('copyDone'));
                } catch {
                  setMessage(say('copyError'));
                }
              }}
            >
              {say('copy')}
            </button>
          </details>
        </div>
      )}
    </Frame>
  );
}
