import { defineMessages } from '@mistriwork/kit/client/messages.js';

export const say = defineMessages({
  sampleWalk: 'Sample walkthrough',
  sampleTitle: 'Find a repeat purchase',
  sampleQuestion: 'Harbour Freight bought SKU-1030 on invoice 1897. Which other invoice includes it?',
  sampleOpen: 'Open invoice 1897',
  sampleExplore: 'Explore examples',
  sampleItem: 'Look at line 2',
  sampleFilter: 'Find every line with SKU-1030 for this customer. You can edit the query afterward.',
  sampleFollow: 'Follow SKU-1030',
  sampleCompare: 'Which other invoice contains SKU-1030?',
  sampleLink: 'Choose the row with a different invoice_id, then follow it to the invoice.',
  sampleLine: 'You found the same product on invoice 1765',
  sampleParent: 'Follow invoice_id to check whether this invoice was paid.',
  sampleConfirm: 'Open invoice 1765',
  sampleFinish: 'Invoice 1765 was paid',
  sampleExamples: 'Explore the invoice view or open Customer review to compare this purchase with the rest of the account.',
  sampleDismiss: 'Dismiss walkthrough',
});
