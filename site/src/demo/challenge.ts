import type { Result } from './query';

export const lines = (invoice: number) => 'invoice_line invoice_id = ' + invoice + ' show sku, sku.name, quantity sort line_no';
export const purchases = (sku: string) => 'invoice_line invoice_id.customer_id = 1 and sku = ' + JSON.stringify(sku)
  + ' show invoice_id, line_no, quantity sort invoice_id, line_no';

// Only the customer-scoped query can answer the question. Another line on
// the same invoice, an unrelated SKU or a similarly named SQL column cannot.
export function otherInvoice(query: string, result: Pick<Result, 'columns' | 'rows'>) {
  if (query !== purchases('SKU-1030')) return;
  const index = result.columns.indexOf('invoice_id');
  const ids = result.rows.map(row => row[index]);
  if (!ids.includes(1897)) return;
  return ids.find((id): id is number => typeof id === 'number' && id !== 1897);
}
