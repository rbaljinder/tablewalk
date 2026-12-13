import { parsePagesConfig } from '@mistriwork/engine/shared/page.js';
import { parseViewsConfig } from '@mistriwork/engine/shared/view.js';
import type { RequestContext } from '@mistriwork/engine/server/http/context.js';
import { CUSTOMER_REVIEW, INVOICE_VIEW } from '../shared/demo.js';

// A named connection can be called "demo", and ids are reusable. The registry
// replaces its config object on update, so a retarget loses the sample marker.
const samples = new WeakSet<object>();
export function markSample(config: object) {
  samples.add(config);
}
export function isSample(registry: RequestContext['registry'], id: string) {
  const config = registry.configOf(id);
  return !!config && samples.has(config);
}

// Use the regular configuration parsers and page/view routes, including their
// validation, links and copy semantics. Never write examples into the config.
const filter = 'status = issued and total > 500';
const invoices = { from: 'invoice', whose: 'customer_id' };
const matching = { ...invoices, query: filter };
const [view] = parseViewsConfig(
  {
    views: [
      {
        id: INVOICE_VIEW,
        name: 'Large issued invoices',
        text: `invoice show id, customer_id, customer_id.name as customer, total, invoice_date where ${filter} sort total desc limit 50`,
      },
    ],
  },
  'sample',
);
const [page] = parsePagesConfig(
  {
    pages: [
      {
        id: CUSTOMER_REVIEW,
        label: 'Customer review',
        base: 'customer',
        listTabs: false,
        sections: [
          { kind: 'fields', title: 'Account', show: ['name', 'country_code.name', 'credit_limit'], columns: 3 },
          { kind: 'metric', title: 'All invoices', ...invoices, measure: 'count', width: 'third' },
          { kind: 'metric', title: 'Issued over 500', ...matching, measure: 'count', width: 'third' },
          { kind: 'metric', title: 'Value of those invoices', ...matching, measure: 'sum total', format: 'money', width: 'third' },
          {
            kind: 'list',
            title: 'Issued invoices over 500',
            ...matching,
            show: ['id', 'invoice_date', 'total', 'status'],
            limit: 10,
            sort: 'total desc',
          },
          { kind: 'breakdown', title: 'All invoices by status', ...invoices, by: 'status', width: 'half' },
          {
            kind: 'timeline',
            title: 'Invoice history',
            width: 'half',
            streams: [{ ...invoices, at: 'invoice_date', text: 'id', badge: 'status' }],
          },
        ],
      },
    ],
  },
  'sample',
);

export function addSampleExamples(ctx: RequestContext, connection: string) {
  if (!isSample(ctx.registry, connection)) return;
  if (!ctx.configViews.some((v) => v.id === view.id)) ctx.configViews.push({ ...view, connection });
  if (!ctx.configPages.some((p) => p.id === page.id)) ctx.configPages.push({ ...page, connection });
}
