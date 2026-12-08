import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  extractBreakdownSeries,
  isTimeBucketLabel,
  parseChartCellNumber,
  renderBreakdownChart,
  type BreakdownChartState,
} from './breakdownCharts.js';

function makeTable(headers: string[], rows: Array<{ cells: Array<string | null>; clickable?: boolean }>): HTMLTableElement {
  const table = document.createElement('table');
  const thead = document.createElement('thead');
  const headRow = document.createElement('tr');
  for (const h of headers) {
    const th = document.createElement('th');
    const btn = document.createElement('button');
    btn.className = 'th-sort';
    btn.textContent = h;
    th.append(btn);
    headRow.append(th);
  }
  thead.append(headRow);
  table.append(thead);

  const tbody = document.createElement('tbody');
  rows.forEach((r, idx) => {
    const tr = document.createElement('tr');
    tr.setAttribute('data-row', String(idx));
    if (r.clickable) tr.className = 'clickable';
    for (const c of r.cells) {
      const td = document.createElement('td');
      if (c === null) {
        const nullSpan = document.createElement('span');
        nullSpan.className = 'null-value';
        nullSpan.textContent = '—';
        td.append(nullSpan);
      } else {
        td.textContent = c;
      }
      tr.append(td);
    }
    tbody.append(tr);
  });
  table.append(tbody);
  return table;
}

afterEach(() => {
  document.body.replaceChildren();
});

describe('breakdownCharts', () => {
  test('parses formatted numbers and recognizes time bucket labels', () => {
    expect(parseChartCellNumber('1,234.50')).toBe(1234.5);
    expect(parseChartCellNumber('$42,000')).toBe(42000);
    expect(parseChartCellNumber('-18.5%')).toBe(-18.5);
    expect(parseChartCellNumber('—')).toBeNull();
    expect(parseChartCellNumber('open')).toBeNull();

    expect(isTimeBucketLabel('2026-04')).toBe(true);
    expect(isTimeBucketLabel('2026-Q2')).toBe(true);
    expect(isTimeBucketLabel('2026-04-15')).toBe(true);
    expect(isTimeBucketLabel('2026')).toBe(true);
    expect(isTimeBucketLabel('paid')).toBe(false);
  });

  test('extracts categorical breakdown and defaults to bar chart with drill-down', () => {
    const table = makeTable(
      ['status ↓', 'count', 'revenue'],
      [
        { cells: ['paid', '120', '$45,000'], clickable: true },
        { cells: ['open', '35', '$12,500'], clickable: true },
        { cells: ['void', '5', '$800'], clickable: true },
      ],
    );
    const series = extractBreakdownSeries(table);
    expect(series).not.toBeNull();
    expect(series!.defaultKind).toBe('bar');
    expect(series!.isTimeSeries).toBe(false);
    expect(series!.drillable).toBe(true);
    expect(series!.measures).toEqual(['count', 'revenue']);
    expect(series!.points[0]).toEqual({ rowIndex: 0, label: 'paid', values: { count: 120, revenue: 45000 } });

    const host = document.createElement('section');
    document.body.append(host);
    const state: BreakdownChartState = { kind: null, measure: null };
    const onSelectRow = vi.fn();
    renderBreakdownChart(host, series!, { state, onSelectRow });

    expect(host.querySelectorAll('.wb-bd-chart-bar-row')).toHaveLength(3);
    const firstBar = host.querySelector('.wb-bd-chart-bar-row');
    firstBar?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(onSelectRow).toHaveBeenCalledWith(0);

    // Switch measure to revenue and chart kind to donut
    const select = host.querySelector('select') as HTMLSelectElement;
    select.value = 'revenue';
    select.dispatchEvent(new Event('change'));
    expect(state.measure).toBe('revenue');

    const donutBtn = Array.from(host.querySelectorAll('.wb-bd-chart-seg-btn')).find((b) => b.textContent === 'Donut');
    donutBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(state.kind).toBe('donut');
    expect(host.querySelectorAll('.wb-bd-donut-slice')).toHaveLength(3);
    expect(host.querySelector('.wb-bd-donut-total')?.textContent).toBe('58.3K');
  });

  test('auto-selects line/area chart for time-bucketed breakdowns and orders chronologically', () => {
    const table = makeTable(
      ['month', 'total'],
      [{ cells: ['2026-03', '300'] }, { cells: ['2026-02', '200'] }, { cells: ['2026-01', '100'] }],
    );
    const series = extractBreakdownSeries(table);
    expect(series).not.toBeNull();
    expect(series!.isTimeSeries).toBe(true);
    expect(series!.defaultKind).toBe('line');

    const host = document.createElement('section');
    document.body.append(host);
    renderBreakdownChart(host, series!, { state: { kind: null, measure: null }, onSelectRow: vi.fn() });

    expect(host.querySelector('.wb-bd-chart-line')).not.toBeNull();
    expect(host.querySelector('.wb-bd-chart-area')).not.toBeNull();
    expect(host.querySelectorAll('.wb-bd-chart-dot')).toHaveLength(3);
  });
});
