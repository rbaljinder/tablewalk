import type { Query, Result } from './query';
import { lines, purchases, otherInvoice } from './challenge';
import { showRecord } from './record';
import { enableFullscreen } from './fullscreen';

const demo = document.querySelector<HTMLElement>('#demo')!;
const button = (name: string) => demo.querySelector<HTMLButtonElement>('[data-' + name + ']')!;
const input = demo.querySelector('textarea')!;
const tables = demo.querySelector('select')!;
const status = demo.querySelector<HTMLElement>('.foot [role=status]')!;
const results = demo.querySelector<HTMLElement>('.results')!;
const hint = demo.querySelector<HTMLElement>('.hint')!;
const steps = demo.querySelectorAll<HTMLButtonElement>('[data-example]');
const modes = demo.querySelectorAll<HTMLButtonElement>('[data-mode]');
const pane = demo.querySelector<HTMLElement>('.pane')!;
const panel = demo.querySelector<HTMLElement>('.record')!;
const catalog = demo.querySelector<HTMLElement>('.catalog')!;
const dialog = demo.querySelector('dialog')!;
const pageSize = () => dialog.open ? 20 : 6;
const money = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const challenge = demo.querySelector<HTMLElement>('.challenge')!;
const prompt = demo.querySelector<HTMLElement>('[data-prompt]')!;
const solved = demo.querySelector<HTMLElement>('[data-solved]')!;
const answer = demo.querySelector<HTMLElement>('[data-answer]')!;
const examples = [input.value, lines(1897), purchases('SKU-1030')];
const hints = [
  hint.textContent!,
  'Follow SKU-1030 to find the other Harbour Freight invoice for that product.',
  'Follow an invoice number back to the other products in that order.',
];

type Entry = Query & { step?: number; offset: number };
const start: Entry = { text: examples[0], mode: 'tablewalk', step: 0, offset: 0 };
const history: Entry[] = [];
let current = start;
let lastQuery = start;
let result: Result | undefined;
let worker: Worker | undefined;
let timeout: number;

function message(text: string, error = false) {
  panel.hidden = true;
  pane.hidden = false;
  const p = document.createElement('p');
  if (error) p.setAttribute('role', 'alert');
  p.textContent = text;
  results.replaceChildren(p);
}

function stop(reason: string) {
  clearTimeout(timeout);
  timeout = 0;
  worker?.terminate();
  worker = undefined;
  status.textContent = 'Press Run to retry';
  message(reason, true);
}

function submit() {
  status.textContent = 'Running…';
  timeout = window.setTimeout(() => stop('Query took too long. Try a smaller result or a simpler join.'), 4000);
  worker!.postMessage(current);
}

let showSql = false;
function run(entry: Entry, remember = true, convert = false) {
  showSql = convert;
  if (remember && result && (entry.text !== current.text || entry.mode !== current.mode || entry.record !== current.record)) {
    history.push(current);
    if (history.length > 50) history.shift();
  }
  current = { ...entry, offset: Math.floor((entry.record ?? entry.offset) / pageSize()) * pageSize() };
  if (entry.mode === 'tablewalk') lastQuery = { ...entry, record: undefined };
  result = undefined;
  input.value = entry.text;
  input.rows = entry.mode === 'sql' ? 6 : 3;
  for (const toggle of modes) toggle.setAttribute('aria-pressed', String(toggle.dataset.mode === entry.mode));
  steps.forEach((step, i) => {
    if (i === entry.step) step.setAttribute('aria-current', 'step');
    else step.removeAttribute('aria-current');
  });
  hint.textContent = entry.step === undefined
    ? 'Try “invoice count by status” in Tablewalk, or switch to SQL to edit the generated statement.'
    : hints[entry.step];
  button('start-invoice').hidden = entry.step !== 0 || entry.record !== undefined;
  button('back').disabled = !history.length;
  button('prev').disabled = button('next').disabled = true;
  challenge.hidden = true;
  results.replaceChildren();
  // Cancel any previous query, including a long-running recursive CTE.
  if (timeout) {
    clearTimeout(timeout);
    worker?.terminate();
    worker = undefined;
  }
  if (worker) return submit();
  status.textContent = 'Loading SQLite…';
  const failed = () => stop('Could not load SQLite. Check your connection or try the full local demo.');
  try {
    worker = new Worker(new URL('./sqlite.worker.ts', import.meta.url), { type: 'module' });
  } catch {
    return failed();
  }
  timeout = window.setTimeout(failed, 30000);
  worker.onerror = failed;
  worker.onmessage = ({ data }) => {
    clearTimeout(timeout);
    timeout = 0;
    if (data.failed) return failed();
    if (data.tables) {
      tables.length = 1;
      catalog.querySelectorAll('button').forEach(item => item.remove());
      for (const name of data.tables) {
        tables.add(new Option(name, name));
        const item = document.createElement('button');
        item.textContent = name;
        item.onclick = () => explore(name);
        catalog.append(item);
      }
      tables.disabled = false;
      return submit();
    }
    if (data.error) {
      status.textContent = 'Query error';
      return message(data.error, true);
    }
    result = data.result;
    if (showSql) return run({ mode: 'sql', text: data.result.sql, offset: 0 });
    render();
    if (!pane.hidden && current.step !== undefined && current.step > 0) {
      if (!solved.hidden) answer.focus();
      else results.focus({ preventScroll: true });
    }
  };
}

function explore(text: string, step?: number) {
  run({ text, mode: 'tablewalk', offset: 0, step });
}

// The three guided examples have shortcuts. Elsewhere, follow the schema.
function link(base: string, column: string, value: string | number, index: number) {
  if (current.step === 0 && column === 'id') return () => explore(lines(Number(value)), 1);
  if (current.step === 1 && column === 'sku') return () => explore(purchases(String(value)), 2);
  if (current.step === 2 && column === 'invoice_id') return () => explore(lines(Number(value)), 1);
  const target = result?.links[column];
  if (typeof target === 'string') return () =>
    run({ mode: 'tablewalk', text: target + ' = ' + JSON.stringify(value), offset: 0, record: 0 });
  if (base && result?.primary.includes(column)) return () => openRecord(index);
}

function openRecord(record: number) {
  if (!result || record < 0) return;
  const entry = { ...current, record, offset: Math.floor(record / pageSize()) * pageSize() };
  if (result.base) {
    run(entry, current.record === undefined);
  } else {
    // Keep a SQL result stable even for expressions such as random().
    current = entry;
    render();
  }
}

function closeRecord() {
  const previous = history.at(-1);
  if (previous?.text === current.text && previous.mode === current.mode && previous.record === undefined) history.pop();
  current = { ...current, record: undefined };
  render();
  results.focus({ preventScroll: true });
}

function displayChallenge(data: Result) {
  const other = current.step === 2 ? otherInvoice(current.text, data) : undefined;
  const step = current.step;
  const text = step === 1 && current.text !== examples[1]
    ? 'Pick a product code to see every time Harbour Freight bought that product.'
    : step === undefined ? '' : hints[step];
  if (step !== undefined) hint.textContent = other ? 'You found the other invoice. Try the next question in the results.' : text;
  challenge.hidden = other === undefined && !(dialog.open && text);
  solved.hidden = other === undefined;
  prompt.hidden = !solved.hidden;
  prompt.textContent = step === 0 ? text + ' Select invoice 1897 to start.' : text;
  if (other !== undefined) {
    answer.textContent = 'Found it! Invoice ' + other + ' also includes SKU-1030.';
    button('followup').textContent = 'What else was on invoice ' + other + '? →';
    button('followup').onclick = () => explore(lines(other), 1);
  }
}

function render() {
  if (!result) return;
  const { rows, columns, truncated, base, start } = result;
  const { record } = current;
  const offset = current.offset - start;
  for (const item of catalog.querySelectorAll('button')) {
    if (base === item.textContent) item.setAttribute('aria-current', 'true');
    else item.removeAttribute('aria-current');
  }
  button('back').disabled = !history.length && record === undefined;
  panel.hidden = record === undefined || !rows[record - start];
  pane.hidden = !panel.hidden;
  if (!panel.hidden && record !== undefined) {
    return showRecord(panel, result, record - start, (text, single) =>
      run({ text, mode: 'tablewalk', offset: 0, record: single ? 0 : undefined }));
  }
  displayChallenge(result);
  const end = Math.min(offset + pageSize(), rows.length);
  button('prev').disabled = current.offset === 0;
  button('next').disabled = end === rows.length && !(base && truncated);
  const range = start || rows.length > pageSize() ? (current.offset + 1) + '–' + (start + end) + ' of ' : '';
  status.textContent = range + (truncated && !base ? 'first ' : '') + (start + rows.length)
    + (truncated && base ? '+' : '') + (start + rows.length === 1 ? ' row' : ' rows');
  if (!rows.length) return message('No rows matched. Try a different filter.');
  const table = document.createElement('table');
  const head = table.createTHead().insertRow();
  const openHeader = document.createElement('th');
  openHeader.className = 'open-cell';
  openHeader.setAttribute('aria-label', 'Open record');
  head.append(openHeader);
  for (const column of columns) {
    const th = document.createElement('th');
    th.scope = 'col';
    th.textContent = column;
    if (base === 'invoice' && column === 'total') th.className = 'amount';
    head.append(th);
  }
  const body = table.createTBody();
  for (let index = offset; index < end; index++) {
    const row = rows[index];
    const tr = body.insertRow();
    const cell = tr.insertCell();
    cell.className = 'open-cell';
    const open = document.createElement('button');
    open.textContent = '›';
    open.title = 'Open ' + (base || 'result') + ' row ' + (start + index + 1);
    open.setAttribute('aria-label', open.title);
    open.onclick = () => openRecord(start + index);
    cell.append(open);
    tr.onclick = event => {
      if (event.target instanceof Element && !event.target.closest('button') && !window.getSelection()?.toString()) openRecord(start + index);
    };
    row.forEach((value, i) => {
      const td = tr.insertCell();
      const column = columns[i];
      const follow = value !== null && link(base, column, value, start + index);
      if (follow) {
        const open = document.createElement('button');
        open.textContent = value + ' →';
        open.onclick = follow;
        td.append(open);
      } else {
        td.textContent = value === null ? 'NULL' : String(value);
        if (base === 'invoice' && column === 'total' && typeof value === 'number') {
          td.textContent = money.format(value);
          td.className = 'amount';
        }
        if (base === 'invoice' && column === 'status') td.className = value === 'paid' ? 'status paid' : 'status';
      }
    });
  }
  results.replaceChildren(table);
  results.scrollTo(0, 0);
}

function runEditor() {
  const text = input.value.trim();
  run({ ...current, text, step: text === current.text ? current.step : undefined, offset: 0 });
}
button('run').onclick = runEditor;
input.onkeydown = event => {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    runEditor();
  }
};
button('reset').onclick = () => {
  history.length = 0;
  run(start, false);
};
button('back').onclick = () => {
  if (current.record !== undefined && !result?.base) return closeRecord();
  const entry = history.pop();
  if (entry) run(entry, false);
  else closeRecord();
};
button('grid').onclick = closeRecord;
button('previous-record').onclick = () => openRecord(current.record! - 1);
button('next-record').onclick = () => openRecord(current.record! + 1);
enableFullscreen(demo, () => {
  const anchor = current.record ?? current.offset;
  current = { ...current, offset: Math.floor(anchor / pageSize()) * pageSize() };
  render();
});
function pageBy(delta: number) {
  if (!result) return;
  const entry = { ...current, offset: current.offset + delta * pageSize() };
  if (entry.offset < result.start || entry.offset >= result.start + result.rows.length) return run(entry, false);
  current = entry;
  render();
}
button('prev').onclick = () => pageBy(-1);
button('next').onclick = () => pageBy(1);
tables.onchange = () => {
  if (tables.value) explore(tables.value);
  tables.value = '';
};
button('start-invoice').onclick = () => {
  explore(examples[1], 1);
  if (matchMedia('(max-width: 62rem)').matches) hint.scrollIntoView({ block: 'start' });
};
steps.forEach((step, i) => step.onclick = () => explore(examples[i], i));
for (const toggle of modes) toggle.onclick = () => {
  if (toggle.dataset.mode === current.mode) return;
  if (current.mode === 'sql') return run(lastQuery);
  if (input.value.trim() !== current.text) {
    return run({ mode: 'tablewalk', text: input.value.trim(), offset: 0 }, true, true);
  }
  run({ mode: 'sql', text: result?.sql ?? 'SELECT * FROM invoice ORDER BY id LIMIT 6', offset: 0 });
};

for (const sample of document.querySelectorAll<HTMLAnchorElement>('[data-sample]')) {
  sample.onclick = () => {
    run({ mode: sample.dataset.language === 'sql' ? 'sql' : 'tablewalk', text: sample.dataset.sample!, offset: 0 });
  };
}

const observer = new IntersectionObserver(entries => {
  if (!entries.some(entry => entry.isIntersecting)) return;
  observer.disconnect();
  if (!worker) run(start, false);
}, { rootMargin: '150px' });
observer.observe(demo);
