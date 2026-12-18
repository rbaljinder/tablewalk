/** What workbenchRecordModals says, in the Workbench room. */
import { defineMessages } from '@mistriwork/kit/client/messages.js';

export const say = defineMessages({
  profileClose: 'Close',
  fixtureModalTitle: 'Extract fixture · {table}',
  fixtureIncludeChildren: 'Include child rows',
  fixtureMaskPii: 'Mask PII',
  fixtureFormatSql: 'SQL INSERTs',
  fixtureFormatJson: 'insert_graph JSON',
  fixtureLoading: 'Walking foreign keys…',
  fixtureFailed: 'Could not extract fixture.',
  fixtureStats: { one: '{count} row across {tables} tables', other: '{count} rows across {tables} tables' },
  fixtureLimits: 'This fixture may be incomplete. Check these limits or dependencies before use — {reasons}.',
  fixtureMasked: 'Masked columns — {columns}. Review other values before sharing.',
  fixtureNoMaskedColumns: 'Masking was requested, but no columns were masked. Review the values before sharing.',
  fixtureCopyBtn: 'Copy fixture',
  fixtureCopiedBtn: 'Copied!',
  copyFailedToast: 'Could not copy to clipboard.',
  compareRecordModalTitle: 'Compare record across environments · {table}',
  compareRecordLoading: 'Reading record across environments…',
  compareRecordFailed: 'Could not compare record across environments.',
  compareFieldCol: 'Field',
  compareMissingRow: 'not found',
  compareDiffBadge: 'differs',
});
