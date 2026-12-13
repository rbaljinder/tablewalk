import type { Query, Result } from './query';

const demo = document.querySelector<HTMLElement>('#demo')!;
const button = (name: string) => demo.querySelector<HTMLButtonElement>('[data-' + name + ']')!;
const input = demo.querySelector('textarea')!;
const tables = demo.querySelector('select')!;
const status = demo.querySelector<HTMLElement>('[role=status]')!;
const results = demo.querySelector<HTMLElement>('.results')!;
const hint = demo.querySelector<HTMLElement>('.hint')!;
const steps = demo.querySelectorAll<HTMLButtonElement>('[data-example]');
const modes = demo.querySelectorAll<HTMLButtonElement>('[data-mode]');
const pageSize = 6;
const money = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const lines = (invoice: number) => 'invoice_line invoice_id = ' + invoice + ' show sku, sku.name, quantity sort line_no';
const purchases = (sku: string) => 'invoice_line invoice_id.customer_id = 1 and sku = ' + JSON.stringify(sku)
  + ' show invoice_id, line_no, quantity sort invoice_id, line_no';
const examples = [input.value, lines(1897), purchases('SKU-1030')];
const hints = [
  hint.textContent!,
  'Pick a product code to see every time Harbour Freight bought that product.',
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
  if (remember && result && (entry.text !== current.text || entry.mode !== current.mode)) {
    history.push(current);
    if (history.length > 50) history.shift();
  }
  current = entry;
  if (entry.mode === 'tablewalk') lastQuery = entry;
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
  button('back').disabled = !history.length;
  button('prev').disabled = button('next').disabled = true;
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
      for (const name of data.tables) tables.add(new Option(name, name));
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
  };
}

function explore(text: string, step?: number) {
  run({ text, mode: 'tablewalk', offset: 0, step });
}

// Keep the guided path scoped to Harbour Freight. Outside that path, link
// common keys to their related rows without guessing at arbitrary SQL aliases.
function link(base: string, column: string, value: string | number) {
  if (current.step === 1 && column === 'sku') return () => explore(purchases(String(value)), 2);
  if (base === 'invoice' && column === 'id') return () => explore(lines(Number(value)), current.step === 0 ? 1 : undefined);
  if (base === 'invoice_line' && column === 'invoice_id') return () => explore(lines(Number(value)), current.step === 2 ? 1 : undefined);
  const reverse: Record<string, string> = {
    'customer.id': 'invoice customer_id', 'product.sku': 'invoice_line sku',
    'work_order.id': 'work_order_note work_order_id', 'country.code': 'customer country_code',
  };
  const target = reverse[base + '.' + column] ?? result?.links[column];
  if (typeof target === 'string') return () => explore(target + ' = ' + JSON.stringify(value));
}

function render() {
  if (!result) return;
  const { rows, columns, truncated, base } = result;
  const { offset } = current;
  const end = Math.min(offset + pageSize, rows.length);
  button('prev').disabled = offset === 0;
  button('next').disabled = end === rows.length;
  status.textContent = (rows.length > pageSize ? (offset + 1) + '–' + end + ' of ' : '')
    + (truncated ? 'first ' : '') + rows.length + (rows.length === 1 ? ' row' : ' rows');
  if (!rows.length) return message('No rows matched. Try a different filter.');
  const table = document.createElement('table');
  const head = table.createTHead().insertRow();
  for (const column of columns) {
    const th = document.createElement('th');
    th.scope = 'col';
    th.textContent = column;
    if (base === 'invoice' && column === 'total') th.className = 'amount';
    head.append(th);
  }
  const body = table.createTBody();
  for (const row of rows.slice(offset, end)) {
    const tr = body.insertRow();
    row.forEach((value, i) => {
      const td = tr.insertCell();
      const column = columns[i];
      const follow = value !== null && link(base, column, value);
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
button('back').onclick = () => run(history.pop()!, false);
button('prev').onclick = () => { current = { ...current, offset: current.offset - pageSize }; render(); };
button('next').onclick = () => { current = { ...current, offset: current.offset + pageSize }; render(); };
tables.onchange = () => {
  if (tables.value) explore(tables.value);
  tables.value = '';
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
