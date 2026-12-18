/**
 * Grid cell inspector, column chooser, copy-rows popover, inline column profile,
 * and column change-impact popovers for the Workbench.
 */
import { splitQuery } from '@mistriwork/engine/shared/clauses.js';
import { api, currentEntry, quote, state, toast, viewportBox, viewportSize } from '@mistriwork/kit/client/core.js';
import { formatNumber } from '@mistriwork/kit/client/locale.js';
import { addHostListener, portalRoot, removeHostListener, shellBody, shellById } from '@mistriwork/kit/client/shellHost.js';
import { barSpan, extentOf, formatChartNumber, valueScale } from '@mistriwork/ui/charts/core.js';
import { say } from './copy/workbench/workbenchGridPopovers.js';

/**
 * Append a joined foreign-key dot-path (`customer_id.name`) to a query's `show` clause.
 * @param {string} queryText
 * @param {string} tableId
 * @param {string[]} baseColumns
 * @param {string} dotPath
 */
export function appendShowProjection(queryText, tableId, baseColumns, dotPath) {
  const base = (queryText ?? '').trim() || tableId;
  const parts = splitQuery(base);
  if (parts.show) {
    const rawCols = parts.show
      .replace(/^(?:show|select)\s+/i, '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (!rawCols.some((c) => c.toLowerCase() === dotPath.toLowerCase() || c.toLowerCase().startsWith(`${dotPath.toLowerCase()} as `))) {
      rawCols.push(dotPath);
    }
    parts.show = `show ${rawCols.join(', ')}`;
  } else {
    const initial = baseColumns.slice(0, 6);
    parts.show = `show ${[...initial, dotPath].join(', ')}`;
  }
  return [parts.table || tableId, parts.filter, parts.show, parts.sort, parts.limit]
    .filter((p) => p && String(p).trim())
    .join(' ')
    .trim();
}

/**
 * Append an equality filter condition to a query's filter clause.
 * @param {string} queryText
 * @param {string} tableId
 * @param {string} condition
 */
function appendEqualityFilter(queryText, tableId, condition) {
  const base = (queryText ?? '').trim() || tableId;
  const parts = splitQuery(base);
  parts.filter = parts.filter ? `${parts.filter} and ${condition}` : condition;
  return [parts.table || tableId, parts.filter, parts.show, parts.sort, parts.limit]
    .filter((p) => p && String(p).trim())
    .join(' ')
    .trim();
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/;

/**
 * Inspect a grid cell's text for structured display (JSON pretty-print, ISO timestamps, UUIDs, multiline text).
 * @param {string} rawText
 * @param {boolean} [isNull]
 */
export function inspectCellValue(rawText, isNull = false) {
  if (isNull) {
    return { kind: /** @type {const} */ ('null'), formatted: 'NULL', meta: [] };
  }
  const trimmed = String(rawText ?? '').trim();
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') {
        const meta = Array.isArray(parsed)
          ? [say('cellMetaJsonItems', { count: parsed.length })]
          : [say('cellMetaJsonKeys', { count: Object.keys(parsed).length })];
        return { kind: /** @type {const} */ ('json'), formatted: JSON.stringify(parsed, null, 2), meta };
      }
    } catch {
      // Not valid JSON; fall through to text inspection.
    }
  }
  if (ISO_TS_RE.test(trimmed)) {
    const d = new Date(trimmed);
    if (!Number.isNaN(d.getTime())) {
      const utc = d.toISOString();
      const local = d.toLocaleString('en-US');
      return {
        kind: /** @type {const} */ ('timestamp'),
        formatted: trimmed,
        meta: [say('cellUtcLabel', { value: utc }), say('cellLocalLabel', { value: local })],
        utc,
        local,
      };
    }
  }
  if (UUID_RE.test(trimmed)) {
    return { kind: /** @type {const} */ ('uuid'), formatted: trimmed, meta: [say('cellMetaChars', { count: trimmed.length })] };
  }
  const text = String(rawText ?? '');
  const lines = text ? text.split(/\r?\n/).length : 0;
  return {
    kind: /** @type {const} */ ('text'),
    formatted: text,
    meta: [say('cellMetaChars', { count: text.length }), say('cellMetaLines', { count: lines })],
  };
}

/**
 * Build an updated query string applying a quick cell filter (`=`, `!=`, `is empty`, `is not empty`).
 * @param {string} queryText
 * @param {string} tableId
 * @param {string} column
 * @param {string | null} value
 * @param {'=' | '!=' | 'empty' | 'not-empty'} op
 */
export function buildQuickCellFilter(queryText, tableId, column, value, op) {
  if (op === 'empty') return appendEqualityFilter(queryText, tableId, `${column} is empty`);
  if (op === 'not-empty') return appendEqualityFilter(queryText, tableId, `${column} is not empty`);
  const literal = quote(value ?? '');
  return appendEqualityFilter(queryText, tableId, `${column} ${op} ${literal}`);
}

/**
 * Read visible column headers and row cells from a rendered Workbench table grid.
 * @param {HTMLTableElement} tableEl
 */
export function extractVisibleGridData(tableEl) {
  const ths = [...tableEl.querySelectorAll('thead th')];
  const columns = ths.map((th) => {
    const col =
      th.getAttribute('data-column') ??
      th.querySelector('.th-filter[data-column]')?.getAttribute('data-column') ??
      th.querySelector('.th-label')?.textContent?.trim() ??
      th.textContent?.trim() ??
      '';
    return col.trim();
  });
  const keepIdx = columns.map((c, i) => (c && c !== '▸' ? i : -1)).filter((i) => i >= 0);
  const keptCols = keepIdx.map((i) => columns[i]);
  /** @type {unknown[][]} */
  const rows = [];
  for (const tr of tableEl.querySelectorAll('tbody tr')) {
    const tds = [...tr.querySelectorAll('td')];
    if (!tds.length) continue;
    rows.push(
      keepIdx.map((ci) => {
        const td = tds[ci];
        if (!td) return null;
        if (td.classList.contains('null') || td.querySelector('.null')) return null;
        const txt = td.textContent?.trim() ?? '';
        if (!txt) return '';
        if (/^-?(?:0|[1-9]\d{0,2}(?:,\d{3})+|[1-9]\d*)(?:\.\d+)?$/.test(txt)) {
          const cleaned = txt.replace(/,/g, '');
          if (Math.abs(Number(cleaned)) <= Number.MAX_SAFE_INTEGER) {
            return Number(cleaned);
          }
        }
        return txt;
      }),
    );
  }
  return { columns: keptCols, rows };
}

/**
 * Build Workbench grid popovers wired to the shell query runner and popover dismissal hook.
 * @param {{ runQueryText: (q: string) => void; closeProfilePopover: () => void; getGridTools: () => typeof import('../shared/sqlScript.js') | undefined }} deps
 */
export function createGridPopovers({ runQueryText, closeProfilePopover, getGridTools }) {
  /**
   * Position and mount a lightweight floating popover clamped inside the viewport.
   * @param {HTMLElement} pop
   * @param {{ left: number; top: number; bottom: number }} anchorBox
   */
  const mountGridPopover = (pop, anchorBox) => {
    const view = viewportSize();
    pop.style.left = `${Math.max(12, Math.min(anchorBox.left, view.width - 360))}px`;
    pop.style.top = `${Math.max(12, Math.min(anchorBox.bottom + 6, view.height - 280))}px`;
    (portalRoot() ?? shellBody()).append(pop);
    let listenersAttached = false;
    const cleanup = () => {
      if (!listenersAttached) return;
      listenersAttached = false;
      removeHostListener(document, 'mousedown', onOutside, true);
      removeHostListener(document, 'keydown', onEsc, true);
    };
    const dismiss = () => {
      cleanup();
      pop.remove();
    };
    const onOutside = (/** @type {MouseEvent} */ ev) => {
      if (!pop.isConnected) {
        cleanup();
        return;
      }
      if (!pop.contains(/** @type {Node} */ (ev.target))) {
        dismiss();
      }
    };
    const onEsc = (/** @type {KeyboardEvent} */ ev) => {
      if (!pop.isConnected) {
        cleanup();
        return;
      }
      if (ev.key === 'Escape') {
        ev.stopPropagation();
        dismiss();
      }
    };
    window.setTimeout(() => {
      if (!pop.isConnected) return;
      listenersAttached = true;
      addHostListener(document, 'mousedown', onOutside, true);
      addHostListener(document, 'keydown', onEsc, true);
    }, 0);
  };

  /**
   * Open the Cell Inspector & Quick Cell Filter popover for a grid cell.
   * @param {HTMLTableCellElement} td
   * @param {string} colName
   * @param {string | null} tableId
   */
  const openCellInspector = (td, colName, tableId) => {
    closeProfilePopover();
    const isNull = td.classList.contains('null') || Boolean(td.querySelector('.null'));
    const rawText = isNull ? '' : td.getAttribute('title') || td.textContent || '';
    const info = inspectCellValue(rawText, isNull);

    const pop = document.createElement('div');
    pop.id = 'wb-cell-inspector-popover';
    pop.className = 'wb-grid-pop';
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', say('cellInspectorTitle', { column: colName }));

    const head = document.createElement('div');
    head.className = 'wb-grid-pop-head';
    const title = document.createElement('span');
    title.className = 'wb-grid-pop-title';
    const nameSpan = document.createElement('span');
    nameSpan.textContent = say('cellInspectorTitle', { column: colName });
    const kindBadge = document.createElement('span');
    kindBadge.className = 'wb-cell-kind-badge';
    kindBadge.textContent =
      info.kind === 'json'
        ? say('cellKindJson')
        : info.kind === 'timestamp'
          ? say('cellKindTimestamp')
          : info.kind === 'uuid'
            ? say('cellKindUuid')
            : info.kind === 'null'
              ? say('cellKindNull')
              : say('cellKindText');
    title.append(nameSpan, kindBadge);
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'wb-col-profile-close';
    closeBtn.textContent = say('profileClose');
    closeBtn.addEventListener('click', () => pop.remove());
    head.append(title, closeBtn);
    pop.append(head);

    if (info.meta.length > 0) {
      const metaEl = document.createElement('div');
      metaEl.className = 'wb-cell-meta';
      for (const m of info.meta) {
        const s = document.createElement('span');
        s.textContent = m;
        metaEl.append(s);
      }
      pop.append(metaEl);
    }

    const pre = document.createElement('pre');
    pre.className = 'wb-cell-pre';
    pre.textContent = info.formatted;
    pop.append(pre);

    const actions = document.createElement('div');
    actions.className = 'wb-cell-actions';

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'wb-pop-action';
    copyBtn.textContent = say('cellCopyValue');
    copyBtn.addEventListener('click', () => {
      void navigator.clipboard
        .writeText(info.formatted)
        .then(() => toast(say('cellCopiedToast'), 'ok'))
        .catch(() => toast(say('copyFailedToast'), 'error'));
    });
    actions.append(copyBtn);

    if (tableId && runQueryText) {
      const entry = currentEntry();
      const baseQuery = typeof entry?.query === 'string' && entry.query.trim() ? entry.query : tableId;
      /** @type {Array<[string, '=' | '!=' | 'empty' | 'not-empty']>} */
      const filterOps = isNull
        ? [
            [say('cellFilterIsEmpty'), 'empty'],
            [say('cellFilterNotEmpty'), 'not-empty'],
          ]
        : [
            [say('cellFilterEquals'), '='],
            [say('cellFilterNotEquals'), '!='],
          ];
      for (const [label, op] of filterOps) {
        const fBtn = document.createElement('button');
        fBtn.type = 'button';
        fBtn.className = 'wb-pop-action';
        fBtn.textContent = label;
        fBtn.addEventListener('click', () => {
          const nextQ = buildQuickCellFilter(baseQuery, tableId, colName, isNull ? null : rawText.trim(), op);
          pop.remove();
          const qInput = /** @type {HTMLInputElement | null} */ (shellById('query'));
          if (qInput) qInput.value = nextQ;
          runQueryText(nextQ);
        });
        actions.append(fBtn);
      }
    }

    pop.append(actions);
    mountGridPopover(pop, viewportBox(td));
  };

  /**
   * Open the searchable Column Chooser / Jump-to-Column popover for a grid table.
   * @param {HTMLElement} anchorEl
   * @param {HTMLTableElement} gridTable
   * @param {string | null} tableId
   */
  const openColumnChooser = (anchorEl, gridTable, tableId) => {
    if (shellById('wb-col-chooser-popover')) {
      shellById('wb-col-chooser-popover')?.remove();
      return;
    }
    closeProfilePopover();
    const ths = [...gridTable.querySelectorAll('thead th')];
    const tableMeta = /** @type {Array<{ id: string; columns?: Array<{ name: string; type: string; primaryKey?: boolean }> }>} */ (
      state.schema?.tables ?? []
    ).find((t) => t.id === tableId);
    const items = ths
      .map((th) => {
        const name = (
          th.getAttribute('data-column') ??
          th.querySelector('.th-filter[data-column]')?.getAttribute('data-column') ??
          th.querySelector('.th-label')?.textContent ??
          th.textContent ??
          ''
        ).trim();
        const colMeta = tableMeta?.columns?.find((c) => c.name === name);
        return { name, th, type: colMeta?.type ?? '', pk: Boolean(colMeta?.primaryKey) };
      })
      .filter((x) => x.name && x.name !== '▸');

    const pop = document.createElement('div');
    pop.id = 'wb-col-chooser-popover';
    pop.className = 'wb-grid-pop';
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', say('columnsBtn'));

    const search = document.createElement('input');
    search.type = 'search';
    search.className = 'wb-col-search';
    search.placeholder = say('columnsSearchPlaceholder');
    search.setAttribute('aria-label', say('columnsSearchPlaceholder'));
    pop.append(search);

    const list = document.createElement('div');
    list.className = 'wb-col-list';
    pop.append(list);

    const renderList = (/** @type {string} */ needle) => {
      list.replaceChildren();
      const q = needle.trim().toLowerCase();
      const matched = q ? items.filter((it) => it.name.toLowerCase().includes(q) || it.type.toLowerCase().includes(q)) : items;
      if (!matched.length) {
        const empty = document.createElement('span');
        empty.className = 'wb-cell-meta';
        empty.textContent = say('columnsNoMatch');
        list.append(empty);
        return;
      }
      for (const it of matched) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'wb-col-item';
        const left = document.createElement('span');
        left.textContent = it.name;
        const right = document.createElement('span');
        right.className = 'wb-col-type';
        right.textContent = it.pk && it.type ? say('colPkType', { type: it.type }) : it.type;
        btn.append(left, right);
        btn.addEventListener('click', () => {
          pop.remove();
          it.th.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
          it.th.classList.add('wb-th-flash');
          window.setTimeout(() => it.th.classList.remove('wb-th-flash'), 1200);
        });
        list.append(btn);
      }
    };

    search.addEventListener('input', () => renderList(search.value));
    renderList('');
    mountGridPopover(pop, viewportBox(anchorEl));
    search.focus();
  };

  /**
   * Open the Copy Rows As popover for visible grid rows.
   * @param {HTMLElement} anchorEl
   * @param {HTMLTableElement} gridTable
   * @param {string} tableName
   */
  const openCopyRowsPopover = (anchorEl, gridTable, tableName) => {
    const gridTools = getGridTools();
    if (!gridTools) return;
    const { formatResultExport } = gridTools;
    if (shellById('wb-copy-rows-popover')) {
      shellById('wb-copy-rows-popover')?.remove();
      return;
    }
    closeProfilePopover();
    const { columns, rows } = extractVisibleGridData(gridTable);
    const pop = document.createElement('div');
    pop.id = 'wb-copy-rows-popover';
    pop.className = 'wb-grid-pop';
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', say('copyRowsBtn'));

    /** @type {Array<[import('../shared/sqlScript.js').ResultExportFormat, string, string]>} */
    const formats = [
      ['csv', say('copyAsCsv'), say('fmtCsv')],
      ['json', say('copyAsJson'), say('fmtJson')],
      ['markdown', say('copyAsMarkdown'), say('fmtMarkdown')],
      ['insert', say('copyAsInsert'), say('fmtInsert')],
      ['in', say('copyAsIn'), say('fmtIn')],
    ];
    for (const [fmt, label, shortName] of formats) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'wb-pop-action';
      btn.textContent = label;
      btn.addEventListener('click', () => {
        const text = formatResultExport(columns, rows, fmt, tableName || 'table_name');
        pop.remove();
        void navigator.clipboard
          .writeText(text)
          .then(() => toast(say('copiedRowsToast', { count: rows.length, format: shortName }), 'ok'))
          .catch(() => toast(say('copyFailedToast'), 'error'));
      });
      pop.append(btn);
    }
    mountGridPopover(pop, viewportBox(anchorEl));
  };

  /**
   * @param {HTMLElement} anchorEl
   * @param {string} tableId
   * @param {string} colName
   * @param {string} currentQuery
   */
  const openColumnProfile = (anchorEl, tableId, colName, currentQuery) => {
    closeProfilePopover();
    const box = viewportBox(anchorEl);
    const pop = document.createElement('div');
    pop.id = 'wb-col-profile-popover';
    pop.className = 'wb-col-profile-popover';
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', colName);
    pop.style.top = `${Math.max(8, Math.round(box.bottom + 6))}px`;
    pop.style.left = `${Math.max(8, Math.min(Math.round(box.left), Math.max(8, viewportSize().width - 350)))}px`;

    const head = document.createElement('div');
    head.className = 'wb-col-profile-head';
    const title = document.createElement('span');
    title.className = 'wb-col-profile-title';
    title.textContent = `${tableId}.${colName}`;
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'wb-col-profile-close';
    closeBtn.textContent = say('profileClose');
    closeBtn.addEventListener('click', closeProfilePopover);
    head.append(title, closeBtn);

    const body = document.createElement('div');
    body.textContent = say('profileLoading', { column: colName });
    pop.append(head, body);
    (portalRoot() ?? shellBody()).append(pop);

    void api('/api/agent/call', {
      name: 'profile',
      arguments: {
        ...(state.activeConnection ? { connection: state.activeConnection } : {}),
        table: tableId,
      },
    })
      .then((reply) => {
        if (!pop.isConnected) return;
        const sc = reply?.structuredContent ?? {};
        const cols = Array.isArray(sc.columns) ? sc.columns : [];
        const info = cols.find((c) => (c?.column ?? c?.name) === colName);
        if (reply?.isError || !info) {
          body.textContent = reply?.content?.[0]?.text ?? say('profileFailed');
          return;
        }
        body.replaceChildren();
        const metrics = document.createElement('div');
        metrics.className = 'wb-col-profile-metrics';
        const rowCount = Number(sc.rows ?? sc.rowCount ?? info.total ?? 0);
        const nullCount = Number(info.nullCount ?? 0);
        const nullPct =
          typeof info.nullFrac === 'number'
            ? Math.round(info.nullFrac * 100)
            : typeof info.nullFraction === 'number'
              ? Math.round(info.nullFraction * 100)
              : rowCount > 0
                ? Math.round((nullCount / rowCount) * 100)
                : 0;

        const addMetric = (/** @type {string} */ text) => {
          const span = document.createElement('span');
          span.className = 'wb-col-profile-metric';
          span.textContent = text;
          metrics.append(span);
        };
        addMetric(say('profileNullPct', { pct: nullPct }));
        if (info.distinct !== undefined && info.distinct !== null) {
          addMetric(say('profileDistinct', { count: formatNumber(Number(info.distinct)) }));
        }
        if (
          info.min !== undefined &&
          info.min !== null &&
          info.max !== undefined &&
          info.max !== null &&
          String(info.min) !== String(info.max)
        ) {
          addMetric(say('profileRange', { min: String(info.min), max: String(info.max) }));
        }
        if (rowCount > 0 || typeof info.nullFrac === 'number' || typeof info.nullFraction === 'number') {
          const fillBar = document.createElement('div');
          fillBar.className = 'wb-col-profile-fill';
          fillBar.setAttribute('aria-hidden', 'true');
          const present = document.createElement('span');
          present.className = 'wb-col-profile-fill-present';
          present.style.width = `${Math.max(0, Math.min(100, 100 - nullPct))}%`;
          fillBar.append(present);
          body.append(fillBar);
        }
        body.append(metrics);

        const top = Array.isArray(info.common ?? info.topValues ?? info.top) ? (info.common ?? info.topValues ?? info.top) : [];
        if (top.length > 0 && runQueryText) {
          const topLabel = document.createElement('div');
          topLabel.className = 'wb-col-profile-top-label';
          topLabel.textContent = say('profileTopValues');
          const chips = document.createElement('div');
          chips.className = 'wb-col-profile-chips';
          const entries = top
            .slice(0, 6)
            .filter((item) => item?.value !== null && item?.value !== undefined)
            .map((item) => {
              const valText = String(item.value);
              const estCount =
                item?.count !== undefined
                  ? Number(item.count)
                  : typeof item?.frac === 'number' && rowCount > 0
                    ? Math.max(1, Math.round(item.frac * rowCount))
                    : undefined;
              const weight =
                estCount !== undefined && Number.isFinite(estCount)
                  ? estCount
                  : typeof item?.frac === 'number' && Number.isFinite(item.frac)
                    ? item.frac
                    : 0;
              return { valText, estCount, weight };
            });
          const weights = entries.map((e) => e.weight).filter((w) => w > 0);
          const scale = weights.length
            ? valueScale(
                {
                  min: 0,
                  max: Math.max(extentOf(weights, 0).max, 1),
                },
                { intervals: 4 },
              )
            : null;
          const zeroAt = scale ? scale.share(0) * 100 : 0;
          for (const { valText, estCount, weight } of entries) {
            const chip = document.createElement('button');
            chip.type = 'button';
            chip.className = 'wb-col-profile-chip';
            if (scale && weight > 0) {
              const span = barSpan(scale.share(weight) * 100, zeroAt, 2);
              const bar = document.createElement('span');
              bar.className = 'wb-col-profile-bar';
              bar.setAttribute('aria-hidden', 'true');
              bar.style.width = `${Math.max(0, Math.min(100, span.length))}%`;
              chip.append(bar);
            }
            const vSpan = document.createElement('span');
            vSpan.className = 'wb-col-profile-chip-val';
            vSpan.textContent = valText.length > 28 ? `${valText.slice(0, 28)}…` : valText;
            chip.append(vSpan);
            if (estCount !== undefined) {
              const cSpan = document.createElement('span');
              cSpan.className = 'wb-col-profile-chip-count';
              cSpan.textContent = estCount >= 10_000 ? formatChartNumber(estCount) : formatNumber(estCount);
              chip.append(cSpan);
            }
            chip.addEventListener('click', () => {
              closeProfilePopover();
              const nextQ = appendEqualityFilter(currentQuery, tableId, `${colName} = ${quote(valText.trim())}`);
              const qInput = /** @type {HTMLInputElement | null} */ (shellById('query'));
              if (qInput) qInput.value = nextQ;
              runQueryText(nextQ);
            });
            chips.append(chip);
          }
          if (chips.childElementCount > 0) body.append(topLabel, chips);
        }
      })
      .catch(() => {
        if (pop.isConnected) body.textContent = say('profileFailed');
      });
  };

  /**
   * @param {HTMLElement} anchorEl
   * @param {string} tableId
   * @param {string} colName
   */
  const openChangeImpact = (anchorEl, tableId, colName) => {
    closeProfilePopover();
    const box = viewportBox(anchorEl);
    const pop = document.createElement('div');
    pop.id = 'wb-col-impact-popover';
    pop.className = 'wb-col-profile-popover';
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', colName);
    pop.style.top = `${Math.max(8, Math.round(box.bottom + 6))}px`;
    pop.style.left = `${Math.max(8, Math.min(Math.round(box.left), Math.max(8, viewportSize().width - 370)))}px`;

    const head = document.createElement('div');
    head.className = 'wb-col-profile-head';
    const title = document.createElement('span');
    title.className = 'wb-col-profile-title';
    title.textContent = `${tableId}.${colName}`;
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'wb-col-profile-close';
    closeBtn.textContent = say('profileClose');
    closeBtn.addEventListener('click', closeProfilePopover);
    head.append(title, closeBtn);

    const body = document.createElement('div');
    body.textContent = say('impactLoading', { column: colName });
    pop.append(head, body);
    (portalRoot() ?? shellBody()).append(pop);

    void api('/api/agent/call', {
      name: 'change_impact',
      arguments: {
        ...(state.activeConnection ? { connection: state.activeConnection } : {}),
        table: tableId,
        column: colName,
      },
    })
      .then((reply) => {
        if (!pop.isConnected) return;
        const sc = reply?.structuredContent;
        if (reply?.isError || !sc) {
          body.textContent = reply?.content?.[0]?.text ?? say('impactFailed');
          return;
        }
        body.replaceChildren();
        const metrics = document.createElement('div');
        metrics.className = 'wb-col-profile-metrics';
        const addMetric = (/** @type {string} */ text) => {
          const span = document.createElement('span');
          span.className = 'wb-col-profile-metric';
          span.textContent = text;
          metrics.append(span);
        };
        if (sc.rows !== undefined && sc.rows !== null) {
          addMetric(say('impactRowsMetric', { count: formatNumber(Number(sc.rows)) }));
        }
        const facts = sc.columnFacts ?? {};
        if (facts.nulls !== undefined && facts.nulls !== null) {
          addMetric(say('impactNullsMetric', { count: formatNumber(Number(facts.nulls)) }));
        }
        if (facts.indexed !== undefined && facts.indexed !== null) {
          addMetric(facts.indexed ? say('impactIndexedMetric') : say('impactUnindexedMetric'));
        }
        if (metrics.childElementCount > 0) body.append(metrics);

        const refs = Array.isArray(sc.referencedBy) ? sc.referencedBy : [];
        if (refs.length > 0) {
          const rHead = document.createElement('div');
          rHead.className = 'wb-col-profile-top-label';
          rHead.textContent = say('impactRefsHeading');
          const rList = document.createElement('div');
          rList.className = 'wb-col-impact-list';
          for (const dep of refs.slice(0, 5)) {
            const item = document.createElement('div');
            item.className = 'wb-col-impact-item';
            const cols = Array.isArray(dep.columns) ? dep.columns.join(', ') : '';
            const countPart = dep.rows !== undefined ? ` · ${formatNumber(Number(dep.rows))}` : '';
            const rulePart = dep.onDelete ? ` · ${dep.onDelete}` : '';
            item.textContent = `${dep.table}.${cols}${countPart}${rulePart}`;
            rList.append(item);
          }
          body.append(rHead, rList);
        }

        const notes = Array.isArray(sc.notes) ? sc.notes : [];
        if (notes.length > 0) {
          const nHead = document.createElement('div');
          nHead.className = 'wb-col-profile-top-label';
          nHead.textContent = say('impactConsequencesHeading');
          const nList = document.createElement('div');
          nList.className = 'wb-col-impact-list';
          for (const note of notes.slice(0, 4)) {
            const item = document.createElement('div');
            item.className = 'wb-col-impact-item';
            item.textContent = String(note);
            nList.append(item);
          }
          body.append(nHead, nList);
        }
      })
      .catch(() => {
        if (pop.isConnected) body.textContent = say('impactFailed');
      });
  };

  return {
    openCellInspector,
    openColumnChooser,
    openCopyRowsPopover,
    openColumnProfile,
    openChangeImpact,
  };
}
