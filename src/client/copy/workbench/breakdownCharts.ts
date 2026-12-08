/** What breakdownCharts says, in the Workbench room (the kit package's client/messages.ts says how the catalog is split). */
import { defineMessages } from '@mistriwork/kit/client/messages.js';

export const say = defineMessages({
  bdChartAriaLabel: 'Breakdown chart',
  bdChartKindBar: 'Bar',
  bdChartKindLine: 'Line',
  bdChartKindDonut: 'Donut',
  bdChartMeasureLabel: 'Measure',
  bdChartClickHint: 'Click a group to open its rows',
  bdChartReadout: '{label}: {value} ({share})',
  bdChartReadoutSimple: '{label}: {value}',
  bdChartOtherSlice: 'Other ({count})',
  bdChartTotalLabel: 'Total',
  bdChartNoPositiveValues: 'Donut chart requires positive values.',
  bdChartShowingTop: 'Showing top {shown} of {total} groups',
});
