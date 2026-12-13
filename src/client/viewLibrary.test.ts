import { expect, it, vi } from 'vitest';
import { personalViews, storeView, VIEW_STORE } from './viewLibrary.js';

vi.mock('@mistriwork/kit/client/core.js', () => ({
  loadJson: (key: string) => JSON.parse(localStorage.getItem(key) ?? '{}'),
  saveJson: (key: string, value: unknown) => {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  },
}));

it('keeps view order, bookmarks, pins and older connection stores when replacing', () => {
  const first = { id: 'one', base: 'invoice', name: 'Large invoices', columns: [{ path: 'id' }] };
  const second = { ...first, id: 'two', name: 'Paid' };
  localStorage.setItem(VIEW_STORE, JSON.stringify({ demo: { views: [first, second], pinned: ['one'] }, other: [first] }));
  const replacement = { ...first, limit: 5 };
  expect(storeView('demo', replacement, first)).toBe('saved');
  expect(storeView('demo', { ...first, limit: 50 }, first)).toBe('changed');
  expect(storeView('demo', { ...replacement, name: 'Paid' }, replacement)).toBe('changed');
  expect(personalViews('demo')).toEqual({ views: [replacement, second], pinned: ['one'] });
  expect(personalViews('other')).toEqual({ views: [first], pinned: [] });
  localStorage.removeItem(VIEW_STORE);
});
