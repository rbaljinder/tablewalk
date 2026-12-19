/**
 * Record-level modals for 1-click fixture extraction and cross-environment
 * record comparison. Loaded lazily from `workbenchEnhancements.js`.
 */
import { api, state, toast } from '@mistriwork/kit/client/core.js';
import { portalRoot, shellBody } from '@mistriwork/kit/client/shellHost.js';
import { say } from './copy/workbench/workbenchRecordModals.js';

/**
 * @param {string} tableId
 * @param {Record<string, unknown>} recordKey
 */
export function openRecordFixtureModal(tableId, recordKey, { closeProfilePopover, setLastModalTrigger }) {
  closeProfilePopover();
  setLastModalTrigger(document.activeElement instanceof HTMLElement ? document.activeElement : null);
  const activeConn = /** @type {Array<{ id: string; redactsRows?: boolean }>} */ (state.connections ?? []).find(
    (c) => c.id === state.activeConnection,
  );
  let includeChildren = true;
  let maskPii = Boolean(activeConn?.redactsRows);
  /** @type {'sql' | 'json'} */
  let format = 'sql';
  /** @type {{ sql: string; tables: Array<{ table: string; rows: unknown[] }> } | null} */
  let latestData = null;

  const backdrop = document.createElement('div');
  backdrop.id = 'wb-record-modal';
  backdrop.className = 'wb-modal-backdrop';
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) closeProfilePopover();
  });

  const card = document.createElement('div');
  card.className = 'wb-modal-card';
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-modal', 'true');
  const titleText = say('fixtureModalTitle', { table: tableId });
  card.setAttribute('aria-label', titleText);

  const head = document.createElement('div');
  head.className = 'wb-modal-head';
  const h2 = document.createElement('h2');
  h2.className = 'wb-modal-title';
  h2.textContent = titleText;
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'wb-col-profile-close';
  closeBtn.textContent = say('profileClose');
  closeBtn.addEventListener('click', closeProfilePopover);
  head.append(h2, closeBtn);

  const toolbar = document.createElement('div');
  toolbar.className = 'wb-fixture-toolbar';

  const checks = document.createElement('div');
  checks.className = 'wb-fixture-checks';

  const childLabel = document.createElement('label');
  childLabel.className = 'wb-fixture-check';
  const childInput = document.createElement('input');
  childInput.type = 'checkbox';
  childInput.checked = includeChildren;
  const childSpan = document.createElement('span');
  childSpan.textContent = say('fixtureIncludeChildren');
  childLabel.append(childInput, childSpan);

  const maskLabel = document.createElement('label');
  maskLabel.className = 'wb-fixture-check';
  const maskInput = document.createElement('input');
  maskInput.type = 'checkbox';
  maskInput.checked = maskPii;
  // The connection policy is enforced even if a caller asks for raw rows.
  maskInput.disabled = Boolean(activeConn?.redactsRows);
  const maskSpan = document.createElement('span');
  maskSpan.textContent = say('fixtureMaskPii');
  maskLabel.append(maskInput, maskSpan);

  const statsSpan = document.createElement('span');
  statsSpan.style.color = 'var(--ink-subtle)';
  checks.append(childLabel, maskLabel, statsSpan);

  const actions = document.createElement('div');
  actions.className = 'wb-fixture-actions';
  const seg = document.createElement('div');
  seg.className = 'wb-sidebar-seg';
  const sqlFmtBtn = document.createElement('button');
  sqlFmtBtn.type = 'button';
  sqlFmtBtn.className = 'wb-sidebar-seg-btn active';
  sqlFmtBtn.textContent = say('fixtureFormatSql');
  const jsonFmtBtn = document.createElement('button');
  jsonFmtBtn.type = 'button';
  jsonFmtBtn.className = 'wb-sidebar-seg-btn';
  jsonFmtBtn.textContent = say('fixtureFormatJson');
  seg.append(sqlFmtBtn, jsonFmtBtn);

  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'wb-col-profile-close';
  copyBtn.textContent = say('fixtureCopyBtn');
  actions.append(seg, copyBtn);
  toolbar.append(checks, actions);

  const pre = document.createElement('pre');
  const notices = document.createElement('div');
  notices.className = 'wb-fixture-notices';
  notices.setAttribute('role', 'status');
  const notice = (/** @type {string} */ text) => {
    const line = document.createElement('div');
    line.textContent = text;
    notices.append(line);
  };
  pre.className = 'wb-fixture-pre';
  pre.textContent = say('fixtureLoading');

  const renderOutput = () => {
    sqlFmtBtn.classList.toggle('active', format === 'sql');
    jsonFmtBtn.classList.toggle('active', format === 'json');
    if (!latestData) return;
    pre.textContent = format === 'sql' ? latestData.sql : JSON.stringify({ tables: latestData.tables }, null, 2);
  };

  sqlFmtBtn.addEventListener('click', () => {
    format = 'sql';
    renderOutput();
  });
  jsonFmtBtn.addEventListener('click', () => {
    format = 'json';
    renderOutput();
  });
  copyBtn.addEventListener('click', () => {
    if (!latestData) return;
    const text = format === 'sql' ? latestData.sql : JSON.stringify({ tables: latestData.tables }, null, 2);
    if (!navigator.clipboard?.writeText) {
      toast(say('copyFailedToast'), 'error');
      return;
    }
    void navigator.clipboard
      .writeText(text)
      .then(() => {
        copyBtn.textContent = say('fixtureCopiedBtn');
        window.setTimeout(() => {
          if (copyBtn.isConnected) copyBtn.textContent = say('fixtureCopyBtn');
        }, 1500);
      })
      .catch(() => {
        toast(say('copyFailedToast'), 'error');
      });
  });

  let reqSeq = 0;
  const loadFixture = () => {
    const seq = ++reqSeq;
    latestData = null;
    notices.replaceChildren();
    copyBtn.disabled = true;
    copyBtn.textContent = say('fixtureCopyBtn');
    statsSpan.textContent = '';
    pre.textContent = say('fixtureLoading');
    void api('/api/agent/call', {
      name: 'fixture',
      arguments: {
        ...(state.activeConnection ? { connection: state.activeConnection } : {}),
        table: tableId,
        key: recordKey,
        children: includeChildren,
        redact: maskPii,
      },
    })
      .then((reply) => {
        if (!backdrop.isConnected || seq !== reqSeq) return;
        const sc = reply?.structuredContent;
        if (reply?.isError || !sc || typeof sc.sql !== 'string') {
          pre.textContent = reply?.content?.[0]?.text ?? say('fixtureFailed');
          return;
        }
        const tablesArr = Array.isArray(sc.tables) ? sc.tables : [];
        const rowTotal = tablesArr.reduce((sum, t) => sum + (Array.isArray(t.rows) ? t.rows.length : 0), 0);
        statsSpan.textContent = say('fixtureStats', { count: rowTotal, tables: tablesArr.length });
        // Keep metadata out of the copied SQL and insert_graph payloads.
        // Hitting a per-child limit does not prove there were additional rows.
        if (sc.truncated?.length) notice(say('fixtureLimits', { reasons: sc.truncated.join(' · ') }));
        if (sc.redactedColumns?.length) notice(say('fixtureMasked', { columns: sc.redactedColumns.join(', ') }));
        else if (sc.redacted) notice(say('fixtureNoMaskedColumns'));
        latestData = { sql: sc.sql, tables: tablesArr };
        copyBtn.disabled = false;
        renderOutput();
      })
      .catch(() => {
        if (backdrop.isConnected && seq === reqSeq) pre.textContent = say('fixtureFailed');
      });
  };

  childInput.addEventListener('change', () => {
    includeChildren = childInput.checked;
    loadFixture();
  });
  maskInput.addEventListener('change', () => {
    maskPii = maskInput.checked;
    loadFixture();
  });

  card.append(head, toolbar, notices, pre);
  backdrop.append(card);
  (portalRoot() ?? shellBody()).append(backdrop);
  closeBtn.focus();
  loadFixture();
}

/**
 * @param {string} tableId
 * @param {Record<string, unknown>} recordKey
 */
export function openRecordCompareModal(tableId, recordKey, { closeProfilePopover, setLastModalTrigger }) {
  closeProfilePopover();
  setLastModalTrigger(document.activeElement instanceof HTMLElement ? document.activeElement : null);
  const backdrop = document.createElement('div');
  backdrop.id = 'wb-record-modal';
  backdrop.className = 'wb-modal-backdrop';
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) closeProfilePopover();
  });

  const card = document.createElement('div');
  card.className = 'wb-modal-card';
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-modal', 'true');
  const titleText = say('compareRecordModalTitle', { table: tableId });
  card.setAttribute('aria-label', titleText);

  const head = document.createElement('div');
  head.className = 'wb-modal-head';
  const h2 = document.createElement('h2');
  h2.className = 'wb-modal-title';
  h2.textContent = titleText;
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'wb-col-profile-close';
  closeBtn.textContent = say('profileClose');
  closeBtn.addEventListener('click', closeProfilePopover);
  head.append(h2, closeBtn);

  const body = document.createElement('div');
  body.textContent = say('compareRecordLoading');
  card.append(head, body);
  backdrop.append(card);
  (portalRoot() ?? shellBody()).append(backdrop);
  closeBtn.focus();

  void api('/api/agent/call', {
    name: 'record',
    arguments: {
      ...(state.activeConnection ? { connection: state.activeConnection } : {}),
      table: tableId,
      key: recordKey,
      envs: 'all',
    },
  })
    .then((reply) => {
      if (!backdrop.isConnected) return;
      const envs = reply?.structuredContent?.environments;
      if (reply?.isError || !Array.isArray(envs) || !envs.length) {
        body.textContent = reply?.content?.[0]?.text ?? say('compareRecordFailed');
        return;
      }
      body.replaceChildren();
      const wrap = document.createElement('div');
      wrap.className = 'wb-compare-wrap';
      const tbl = document.createElement('table');
      tbl.className = 'wb-compare-table';

      const thead = document.createElement('thead');
      const headRow = document.createElement('tr');
      const fieldTh = document.createElement('th');
      fieldTh.textContent = say('compareFieldCol');
      headRow.append(fieldTh);
      for (const envEntry of envs) {
        const th = document.createElement('th');
        th.textContent = envEntry.env ? `${envEntry.name} (${envEntry.env})` : String(envEntry.name ?? envEntry.connection);
        headRow.append(th);
      }
      thead.append(headRow);

      const schemaCols =
        /** @type {Array<{ id: string; name: string; columns?: Array<{ name: string }> }>} */ (state.schema?.tables ?? [])
          .find((t) => t.id === tableId || t.name === tableId)
          ?.columns?.map((c) => c.name) ?? [];
      const colSet = new Set(schemaCols);
      for (const envEntry of envs) {
        const rowObj = envEntry?.result?.row;
        if (rowObj && typeof rowObj === 'object') {
          for (const k of Object.keys(rowObj)) colSet.add(k);
        }
      }

      const tbody = document.createElement('tbody');
      for (const col of colSet) {
        const tr = document.createElement('tr');
        tr.className = 'wb-compare-row';
        const serialized = envs.map((envEntry) => {
          if (!envEntry.ok || !envEntry.result?.found) return '__MISSING_ROW__';
          const val = envEntry.result.row?.[col];
          return val === undefined ? 'null' : JSON.stringify(val);
        });
        const isDiff = new Set(serialized).size > 1;
        if (isDiff) tr.classList.add('is-diff');

        const nameTd = document.createElement('td');
        nameTd.textContent = col;
        if (isDiff) {
          const diffBadge = document.createElement('span');
          diffBadge.className = 'wb-masked-col-pill';
          diffBadge.textContent = say('compareDiffBadge');
          nameTd.append(diffBadge);
        }
        tr.append(nameTd);

        for (const envEntry of envs) {
          const td = document.createElement('td');
          if (!envEntry.ok || !envEntry.result?.found) {
            const span = document.createElement('span');
            span.className = 'wb-compare-missing';
            span.textContent = !envEntry.ok && envEntry.error ? String(envEntry.error) : say('compareMissingRow');
            td.append(span);
          } else {
            const val = envEntry.result.row?.[col];
            if (val === null || val === undefined) {
              const span = document.createElement('span');
              span.className = 'wb-compare-missing';
              span.textContent = 'null';
              td.append(span);
            } else {
              td.textContent = typeof val === 'object' ? JSON.stringify(val) : String(val);
            }
          }
          tr.append(td);
        }
        tbody.append(tr);
      }
      tbl.append(thead, tbody);
      wrap.append(tbl);
      body.append(wrap);
    })
    .catch(() => {
      if (backdrop.isConnected) body.textContent = say('compareRecordFailed');
    });
}
