// Stable links into the generated sample. These are never connection names.
export const INVOICE_VIEW = 'config-tablewalk-demo-invoices';
export const CUSTOMER_REVIEW = 'config-tablewalk-demo-customer';
export const REPEAT_PURCHASE =
  'invoice_line invoice_id.customer_id = 1 and sku = "SKU-1030" show invoice_id, line_no, quantity sort invoice_id, line_no';
