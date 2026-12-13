import { loadJson, saveJson } from '@mistriwork/kit/client/core.js';
import type { ViewDef } from '@mistriwork/engine/shared/view.js';

export const VIEW_STORE = 'mistri.composer.v1';
export type PersonalView = ViewDef & { query?: string };
type Bucket = { views: PersonalView[]; pinned: string[] };
type Stores = Record<string, Bucket | PersonalView[]>;

export function personalViews(connection: string, stores: Stores = loadJson(VIEW_STORE, {})): Bucket {
  const bucket = stores[connection];
  return Array.isArray(bucket) ? { views: bucket, pinned: [] } : { views: bucket?.views ?? [], pinned: bucket?.pinned ?? [] };
}

// Replacing a view is an edit of its identity. The URL, pins and list
// position stay valid. Never delete a second view as a side effect of renaming.
export function storeView(connection: string, view: PersonalView, previous?: PersonalView) {
  const stores: Stores = loadJson(VIEW_STORE, {});
  const bucket = personalViews(connection, stores);
  const index = bucket.views.findIndex((v) => v.id === view.id);
  if (
    JSON.stringify(bucket.views[index]) !== JSON.stringify(previous) ||
    bucket.views.some((v) => v.id !== view.id && v.name === view.name)
  )
    return 'changed';
  const views = [...bucket.views];
  if (index === -1) views.push(view);
  else views[index] = view;
  return saveJson(VIEW_STORE, { ...stores, [connection]: { ...bucket, views } }) ? 'saved' : 'failed';
}
