import assert from 'node:assert/strict';
import { test } from 'node:test';
import { desktopNotes } from '../scripts/desktop-release-notes.mjs';

const changelog = '## 1.4.10\n\nLater release\n\n## 1.4.1\r\n\r\nPage fixes\r\n\r\n## 1.4.0\nOlder release';

test('unsigned Mac builds warn users and select only the matching changelog section', () => {
  const notes = desktopNotes(changelog, 'v1.4.1', 'unsigned');
  assert.ok(notes.startsWith('Page fixes\n\n### Desktop installers'));
  assert.match(notes, /macOS app is unsigned/);
  assert.doesNotMatch(notes, /signed and notarized|Later release|Older release/);
});

test('the signing claim requires a verified Mac result, even without changelog notes', () => {
  const notes = desktopNotes('', 'v1.4.1', 'notarized');
  assert.match(notes, /macOS app is signed and notarized/);
  for (const status of ['', 'true', 'signed']) {
    assert.throws(() => desktopNotes(changelog, 'v1.4.1', status), /invalid macOS signing status/);
  }
});
