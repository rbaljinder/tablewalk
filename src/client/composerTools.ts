/**
 * The kit publishes the composer surface and its query language, but not its
 * mutable store. Keep the Workbench's integration with the rendered Text
 * control here. Never infer a query or a record key from formatted cells.
 */
import { INVOICE_VIEW } from '../shared/demo.js';
import { isSampleConnection } from './sampleWalk.js';
import { currentEntry, go, state, tableView, toast } from '@mistriwork/kit/client/core.js';
import { confirmFor, promptFor } from '@mistriwork/kit/client/prompt.js';
import { sessionIdentity, subscribeSessionIdentity } from '@mistriwork/kit/client/sessionIdentity.js';
import { textToView } from '@mistriwork/engine/shared/viewtext.js';
import { personalViews, storeView, VIEW_STORE, type PersonalView } from './viewLibrary.js';
import { say } from './copy/workbench/composerTools.js';
import { browseResults, openLibrary } from './components/ViewLibrary.js';

const pause = (delay: number) => new Promise((resolve) => setTimeout(resolve, delay));
// Only the last result walk needs a return point. Keep unsaved edits in
// memory, scoped to the exact composer URL and session. Do not put new
// filter values into named bookmarks or into permanent browser storage.
let returning:
  | { url: string; connection: string; text: string; name: string; original?: PersonalView; scroll: { top: number; left: number }[] }
  | undefined;
subscribeSessionIdentity(() => {
  returning = undefined;
});
const panes = (root: HTMLElement) =>
  Array.from(
    root.querySelectorAll<HTMLElement>('.composer-body,.composer-side,.composer-main,.composer-preview,.composer-preview .table-wrap'),
  );
function edit(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const prototype = field instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, 'value')?.set?.call(field, value);
  field.dispatchEvent(new Event('input', { bubbles: true }));
}
export function attachComposer(root: HTMLElement, initialBookmark = false) {
  const actions = root.querySelector<HTMLElement>('.composer-bar-actions');
  const input = root.querySelector<HTMLInputElement>('.composer-name');
  const toggle = actions?.querySelector<HTMLButtonElement>('button[aria-pressed]');
  const buttons = actions?.querySelectorAll<HTMLButtonElement>('button:not([aria-pressed]):not(.composer-close)');
  if (!actions || !input || !toggle || buttons?.length !== 2 || root.querySelector('.tw-view-actions')) return;

  const [saveAs, save] = buttons;
  const strip = document.createElement('div');
  strip.className = 'tw-view-actions';
  const scope = document.createElement('span');
  strip.append(scope);
  const add = (label: string, action: () => void) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'ghost';
    button.textContent = label;
    button.onclick = action;
    strip.append(button);
    return button;
  };
  add(say('library'), () => {
    if (root.classList.contains('tw-view-missing')) {
      actions.querySelector<HTMLButtonElement>('.composer-close')?.click();
    }
    void openLibrary();
  });
  const share = add(say('share'), () => void run('share'));
  const browse = add(say('browse'), () => void run('browse'));
  actions.closest('.composer-bar')!.after(strip);

  let revision = 0;
  let lastEdit = 0;
  let busy = false;
  const connection = state.activeConnection!;
  const owner = sessionIdentity();
  const live = () => root.isConnected && connection === state.activeConnection && owner === sessionIdentity();
  const activeId = () => {
    const tab = currentEntry()?.tab;
    return typeof tab === 'string' && tab.startsWith('view:') ? tab.slice(5) : '';
  };
  const resume = returning?.connection === connection && returning.url === location.href ? returning : undefined;
  returning = undefined;
  // Check a save against the definition loaded by this editor. Reading the
  // baseline at Save time would silently accept edits from a different tab.
  let loadedId = activeId();
  const readOriginal = (id: string) => (id ? personalViews(connection).views.find((v) => v.id === id) : undefined);
  let original = resume?.original ?? readOriginal(loadedId);
  let restoring = Boolean(resume);
  async function restore() {
    if (!resume || !live() || !restoring || revision) return;
    restoring = false;
    const wasOpen = toggle!.getAttribute('aria-pressed') === 'true';
    if (!wasOpen) toggle!.click();
    await pause(0);
    if (!live() || revision) return;
    const area = root.querySelector<HTMLTextAreaElement>('.composer-text');
    if (area && area.value.trim() !== resume.text) {
      edit(area, resume.text);
      await pause(0);
      if (!live()) return;
      root.querySelector<HTMLButtonElement>('.composer-text-apply')?.click();
    }
    if (input!.value !== resume.name) edit(input!, resume.name);
    if (!wasOpen) toggle!.click();
    requestAnimationFrame(() =>
      panes(root).forEach((el, i) => {
        const position = resume.scroll[i];
        if (position) el.scrollTo(position);
      }),
    );
  }
  const refresh = () => {
    if (!live()) return;
    const id = activeId();
    // On an unknown bookmark the kit changes the entry to a fresh inline
    // preview. Keep the recovery notice until a real selection or navigation.
    const selected = root.querySelector('.composer-saved-item.active');
    if (selected) initialBookmark = false;
    const missing = Boolean((id || initialBookmark) && root.querySelector('.composer-preview .result-head') && !selected);
    if (!missing && restoring && root.querySelector('.composer-preview table')) void restore();
    if (id !== loadedId) {
      loadedId = id;
      original = readOriginal(id);
    }
    const label = missing
      ? say('missing')
      : !id
        ? say('unsaved')
        : original
          ? say('localOnly')
          : id === INVOICE_VIEW && isSampleConnection()
            ? say('example')
            : say('fromConfig');
    if (scope.textContent !== label) scope.textContent = label;
    root.classList.toggle('tw-view-missing', missing);
    // Keep the opener focusable while a modal owns focus. The busy guard in
    // run prevents re-entry and the modal can return focus on dismissal.
    browse.disabled = share.disabled = missing;
    for (const button of [browse, share]) button.setAttribute('aria-disabled', String(missing || busy));
    // The kit's fixed invoice example is invalid on other tables. Check
    // examples against the current schema, including on base changes.
    const field = root.querySelector<HTMLInputElement>('.composer-query');
    const table = currentEntry()?.table;
    if (field && table && field.dataset.twBase !== table) {
      field.dataset.twBase = table;
      const example = table === 'invoice' ? say('invoiceExample') : table === 'customer' ? say('customerExample') : '';
      field.placeholder =
        example && !textToView(state.schema, table + ' where ' + example).errors.length ? example : say('filterPlaceholder');
      const hint = root.querySelector('.composer-filter .composer-hint');
      if (hint) hint.textContent = say('filterHint');
    }
    // React's uncontrolled limit input keeps the previous number when
    // selecting a different definition. It must agree with the next preview.
    const rows = root.querySelector<HTMLInputElement>('.composer-limit');
    if (rows && rows !== root.ownerDocument.activeElement && rows.defaultValue && rows.value !== rows.defaultValue)
      rows.value = rows.defaultValue;
  };
  const observer = new MutationObserver(refresh);
  observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['value'] });
  refresh();
  const edited = () => {
    revision++;
    lastEdit = Date.now();
  };
  root.addEventListener('input', edited);
  root.addEventListener(
    'click',
    (event) => {
      if (event.target instanceof Element && !event.target.closest('.tw-view-actions,.composer-bar')) edited();
    },
    true,
  );

  async function definition() {
    // The kit debounces visual edits. Refuse stale previews and pending
    // manual text changes rather than exporting the previous result.
    const rev = revision;
    if (Date.now() - lastEdit < 300) await pause(300);
    const opened = toggle!.getAttribute('aria-pressed') === 'false';
    if (opened) {
      toggle!.click();
      await pause(0);
    }
    try {
      const text = root.querySelector<HTMLTextAreaElement>('.composer-text')?.value.trim();
      const pending = root.querySelector('.composer-text-apply:not(:disabled),.composer-errors,.composer-preview .loading');
      const running = root.querySelector('.composer-preview .result-head .stat:last-child')?.textContent === '…';
      if (
        !text ||
        rev !== revision ||
        !live() ||
        pending ||
        running ||
        !root.querySelector('.composer-preview table, .composer-preview .result-head')
      )
        throw new Error(say('invalid'));
      const result = textToView(state.schema, text);
      if (!result.view || result.errors.length) throw new Error(result.errors[0]?.message ?? say('invalid'));
      return { text, view: result.view };
    } finally {
      if (opened && live()) toggle!.click();
    }
  }

  async function run(action: 'save' | 'copy' | 'share' | 'browse') {
    if (busy || !live() || root.classList.contains('tw-view-missing')) return;
    busy = true;
    refresh();
    try {
      const { view, text } = await definition();
      const name = input!.value.trim() || view.base;
      if (action === 'browse') {
        const resume = {
          url: location.href,
          connection,
          text,
          name: input!.value,
          original,
          scroll: panes(root).map(({ scrollTop: top, scrollLeft: left }) => ({ top, left })),
        };
        await browseResults({ ...view, name }, () => {
          if (live()) returning = resume;
        });
        return;
      }
      if (action === 'share') {
        const value = JSON.stringify({ views: [{ name, connection, text }] }, null, 2);
        const answer = await promptFor({
          title: say('review'),
          label: say('config'),
          hint: say('privacy'),
          value,
          multiline: true,
          confirmLabel: say('copy'),
        });
        if (answer && live()) {
          await navigator.clipboard.writeText(answer);
          toast(say('copied'), 'ok');
        }
        return;
      }
      const list = personalViews(connection).views;
      const existing = original;
      const update = action === 'save' && existing;
      const requested = update
        ? name
        : await promptFor({
            title: say('prompt'),
            label: say('common.name'),
            hint: say('saveHint', { connection }),
            value: name,
            confirmLabel: say('common.save'),
          });
      if (!requested || !live()) return;
      const clash = list.find((v) => v.name === requested);
      if (update && clash && existing.id !== clash.id) throw new Error(say('changed'));
      if (
        !update &&
        clash &&
        !(await confirmFor({ title: say('conflict', { name: requested }), body: say('replaceHint'), confirmLabel: say('replace') }))
      )
        return;
      if (!live()) return;
      const prior = update || clash;
      const id = prior?.id ?? 'v' + (crypto.randomUUID?.() ?? Date.now());
      const next = { ...view, id, name: requested, query: root.querySelector<HTMLInputElement>('.composer-query')?.value };
      // Serialize cooperating tabs where Web Locks are available. Recheck
      // the stored value inside the lock, after any replacement prompt.
      const write = () => (live() ? storeView(connection, next, prior) : 'changed');
      const status = navigator.locks ? await navigator.locks.request(VIEW_STORE, write) : write();
      if (!live()) return;
      if (status !== 'saved') throw new Error(status === 'failed' ? say('failure') : say('changed'));
      loadedId = id;
      original = next;
      toast(say('saved', { name: requested }), 'ok');
      go(tableView(view.base, view.base, 'view:' + id), 'replace');
    } catch (err) {
      if (live()) toast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      busy = false;
      refresh();
    }
  }
  // Reuse both native controls, including their accessible keyboard actions.
  for (const button of [saveAs, save])
    button.addEventListener(
      'click',
      (event) => {
        event.stopPropagation();
        void run(button === saveAs ? 'copy' : 'save');
      },
      true,
    );
}
