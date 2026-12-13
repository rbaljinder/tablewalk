import { currentEntry, go, openRecord, state, tableView, whenConnectionChanges } from '@mistriwork/kit/client/core.js';
import { shellById, shellQuery } from '@mistriwork/kit/client/shellHost.js';
import { say } from './copy/workbench/sampleWalk.js';

import { REPEAT_PURCHASE } from '../shared/demo.js';

export function isSampleConnection() {
  return state.connections?.some((c: { id: string; sample?: boolean }) => c.id === state.activeConnection && c.sample);
}

function recordStep() {
  const entry = currentEntry();
  if (entry?.kind === 'table' && entry.query === REPEAT_PURCHASE) return 'compare';
  if (entry?.kind !== 'row') return;
  if (entry.table === 'invoice') {
    if (String(entry.key?.id) === '1897') return 'item';
    if (String(entry.key?.id) === '1765') return 'finish';
  }
  if (entry.table === 'invoice_line' && String(entry.key?.invoice_id) === '1765' && String(entry.key?.line_no) === '3') return 'line';
}

// A hint in the real Workbench. Navigation, the editable query and Back all
// belong to the usual record/grid surfaces. Leave no progress in storage.
export function sampleWalk(library: () => void) {
  let started = false;
  let dismissed = false;
  whenConnectionChanges(() => {
    started = dismissed = false;
  });

  return () => {
    const previous = shellById('wb-sample-walk');
    if (dismissed || !isSampleConnection()) {
      previous?.remove();
      return;
    }
    const landing = shellQuery('#content > .panel-pad > .landing-top');
    const step = landing ? 'start' : started && recordStep();
    const anchor = landing ?? shellQuery('#content > .record, #content > .grid-host');
    if (!step || !anchor) {
      previous?.remove();
      return;
    }
    if (previous?.dataset.step === step && previous.nextElementSibling === anchor) return;
    previous?.remove();
    const guide = document.createElement('aside');
    guide.id = 'wb-sample-walk';
    guide.dataset.step = step;
    guide.setAttribute('aria-label', say('sampleWalk'));
    const copy = document.createElement('div');
    const title = document.createElement('strong');
    const detail = document.createElement('span');
    const [heading, hint] = {
      start: [say('sampleTitle'), say('sampleQuestion')],
      item: [say('sampleItem'), say('sampleFilter')],
      compare: [say('sampleCompare'), say('sampleLink')],
      line: [say('sampleLine'), say('sampleParent')],
      finish: [say('sampleFinish'), say('sampleExamples')],
    }[step];
    title.textContent = heading;
    detail.textContent = hint;
    copy.append(title, detail);
    guide.append(copy);
    const action = (label: string, run: () => void, style = 'primary') => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = style;
      button.textContent = label;
      button.onclick = () => {
        if (guide.isConnected && isSampleConnection()) run();
      };
      guide.append(button);
      return button;
    };
    if (step === 'start') {
      action(say('sampleOpen'), () => {
        started = true;
        openRecord('invoice', { id: 1897 }, '1897');
      });
      action(say('sampleExplore'), library, 'ghost');
    } else if (step === 'item') {
      action(say('sampleFollow'), () => go(tableView('invoice_line', REPEAT_PURCHASE)));
    } else if (step === 'line') {
      action(say('sampleConfirm'), () => openRecord('invoice', { id: 1765 }, '1765'));
    } else if (step === 'finish') {
      action(say('sampleExplore'), library);
    }
    const close = action(
      '×',
      () => {
        dismissed = true;
        guide.remove();
        shellById('query')?.focus();
      },
      'ghost',
    );
    close.setAttribute('aria-label', say('sampleDismiss'));
    close.title = say('sampleDismiss');
    const dismiss = document.createElement('div');
    dismiss.className = 'wb-walk-dismiss';
    dismiss.append(close);
    guide.append(dismiss);
    anchor.before(guide);
  };
}
