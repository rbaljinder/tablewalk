import { customerTemplate as page } from '../shared/customerTemplate.js';
import { parseViewsConfig } from '@mistriwork/engine/shared/view.js';
import type { RequestContext } from '@mistriwork/engine/server/http/context.js';
import { INVOICE_VIEW } from '../shared/demo.js';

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
const [view] = parseViewsConfig(
  {
    views: [
      {
        id: INVOICE_VIEW,
        name: 'Large issued invoices',
        text: `invoice show id, customer_id, customer_id.name as customer, total, invoice_date where status = issued and total > 500 sort total desc limit 50`,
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
