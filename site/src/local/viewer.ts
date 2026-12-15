import LocalWorker from './local.worker.ts?worker&inline';
import wasm from 'sql.js/dist/sql-wasm-browser.wasm?url';
import { showRecord } from '../demo/record';
import type { Action, Page } from './database';

const element = (id: string) => document.getElementById(id)!;
const button = (id: string) => element(id) as HTMLButtonElement;
const picker = element('file') as HTMLInputElement;
const tables = element('tables') as HTMLSelectElement;
const browser = element('browser');
const record = element('record');
const table = document.querySelector('table')!;
const status = element('status');
const heading = document.querySelector('h2')!;
const previous = record.querySelector<HTMLButtonElement>('[data-previous-record]')!;
const next = record.querySelector<HTMLButtonElement>('[data-next-record]')!;
let worker: Worker | undefined;
let binary: ArrayBuffer;
let timer: number;
function closeFile(message: string) {
  clearTimeout(timer);
  worker?.terminate();
  worker = undefined;
  picker.value = '';
  picker.disabled = true;
  element('welcome').hidden = browser.hidden = button('close').hidden = true;
  button('restart').hidden = !binary;
  status.textContent = message;
  tables.replaceChildren();
  table.replaceChildren();
  for (const selector of ['h2', 'h3', '.identity', 'dl', '[data-relations]', '[data-position]', '#range'])
    browser.querySelector(selector)!.replaceChildren();
}
function send(action: File | Action) {
  if (!worker || browser.inert) return;
  browser.inert = true;
  element('welcome').hidden = true;
  button('close').hidden = false;
  button('close').textContent = 'Cancel read';
  status.textContent = 'Reading locally…';
  timer = window.setTimeout(() => closeFile('Read timed out. Try a smaller backup.'), 10000);
  worker.postMessage(action);
}
function show(page: Page) {
  const { base, rows, columns, index, start, truncated } = page;
  if (!tables.length) tables.replaceChildren(...page.tables.map((name) => new Option(name, name)));
  tables.value = base;
  heading.hidden = index !== undefined;
  heading.textContent = base;
  button('back').disabled = !page.back;
  browser.hidden = browser.inert = false;
  status.textContent = 'In memory · Read only';
  button('close').textContent = 'Close file';
  element('list').hidden = index !== undefined;
  record.hidden = index === undefined;
  table.replaceChildren();
  if (index !== undefined) {
    showRecord(record, page, index, (link) => send({ link }));
    return;
  }
  const header = table.createTHead().insertRow();
  for (const name of ['Record', ...columns]) {
    const th = document.createElement('th');
    th.textContent = name;
    header.append(th);
  }
  const body = table.createTBody();
  rows.forEach((values, row) => {
    const tr = body.insertRow();
    const open = document.createElement('button');
    open.textContent = 'Open ' + (start + row + 1);
    tr.onclick = () => send({ row });
    tr.insertCell().append(open);
    for (const value of values) {
      const cell = tr.insertCell();
      cell.textContent = value === null ? 'NULL' : String(value);
      if (value === null) cell.className = 'empty';
    }
  });
  button('prev').disabled = start === 0;
  button('next').disabled = !truncated;
  element('range').textContent = rows.length ? start + 1 + '–' + (start + rows.length) : 'No rows';
  table.parentElement!.scrollTo(0, 0);
  heading.focus();
}
function start() {
  browser.inert = false;
  button('restart').hidden = true;
  element('welcome').hidden = false;
  status.textContent = 'Preparing SQLite…';
  const instance = (worker = new LocalWorker());
  instance.onerror = (e) => {
    e.preventDefault();
    closeFile('SQLite stopped. Try a smaller snapshot.');
  };
  instance.onmessage = ({ data }) => {
    if (worker !== instance) return;
    clearTimeout(timer);
    if (data.ready) {
      status.textContent = 'Ready to work offline';
      picker.disabled = false;
    } else if (data.page) show(data.page);
    else closeFile(data.error || 'Could not start SQLite. Reload to try again.');
  };
  instance.postMessage(binary);
}
picker.onchange = () => {
  const file = picker.files?.[0];
  picker.value = '';
  if (file) send(file);
};
tables.onchange = button('reset').onclick = () => send({ table: tables.selectedIndex });
button('rows').onclick = () => send('rows');
button('back').onclick = () => send('back');
button('prev').onclick = previous.onclick = () => send({ move: -1 });
button('next').onclick = next.onclick = () => send({ move: 1 });
button('close').onclick = () => closeFile('File closed. Session cleared.');
button('restart').onclick = start;
window.addEventListener('pagehide', () => closeFile('Session cleared.'));

// Cache only the runtime, so every file can get a fresh worker even offline.
fetch(wasm)
  .then(async (response) => {
    if (!response.ok) throw new Error();
    binary = await response.arrayBuffer();
    const policy = document.createElement('meta');
    policy.httpEquiv = 'Content-Security-Policy';
    policy.content = "connect-src 'none'";
    document.head.append(policy);
    start();
  })
  .catch(() => closeFile('Could not load SQLite. Reconnect and reload this page.'));
