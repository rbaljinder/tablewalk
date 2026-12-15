import { parsePagesConfig } from '@mistriwork/engine/shared/page.js';
import { CUSTOMER_REVIEW } from './demo.js';
const filter = 'status = issued and total > 500';
const invoices = { from: 'invoice', whose: 'customer_id' };
const matching = { ...invoices, query: filter };
export const [customerTemplate] = parsePagesConfig(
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
