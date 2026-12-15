import type { SqlValue } from 'sql.js';

export function display(value: SqlValue) {
  if (value instanceof Uint8Array) return '[' + value.length + ' bytes]';
  if (typeof value === 'string' && value.length > 512) return value.slice(0, 512) + '…';
  return value;
}
