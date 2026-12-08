/**
 * Interactive Breakdown Charts powered by `@mistriwork/ui/charts/core.js`.
 *
 * Dynamically imported from `workbenchEnhancements.js` only when a Breakdown view
 * is mounted, adding zero bytes to the cold first-paint JS/CSS budget.
 *
 * Supports three chart modes — Horizontal Bar, Area/Line (auto-selected for time
 * buckets), and Donut — with a measure switcher, hover readout, and click-to-drill-down
 * into the corresponding breakdown table row.
 */
import {
  AXIS_CHAR_PX,
  areaPath,
  barSpan,
  donutArcs,
  estimateTextWidth,
  extentOf,
  formatChartNumber,
  linePath,
  pointAlong,
  readChartValue,
  thinAxisLabels,
  valueScale,
} from '@mistriwork/ui/charts/core.js';
import { say } from './copy/workbench/breakdownCharts.js';

export type BreakdownChartKind = 'bar' | 'line' | 'donut';

export interface BreakdownPoint {
  rowIndex: number;
  label: string;
  values: Record<string, number | null>;
}

export interface BreakdownSeriesData {
  labelHeader: string;
  measures: string[];
  points: BreakdownPoint[];
  isTimeSeries: boolean;
  defaultKind: BreakdownChartKind;
  drillable: boolean;
  signature: string;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const TIME_BUCKET_RE = /^(?:\d{4}|\d{4}-\d{2}|\d{4}-Q[1-4]|\d{4}-W\d{2}|\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?)?)$/;
const CHART_COLORS = [
  'var(--chart-1, var(--accent))',
  'var(--chart-2, var(--status-info))',
  'var(--chart-3, var(--status-good))',
  'var(--chart-4, var(--status-warning))',
  'var(--chart-5, var(--status-critical))',
  'var(--chart-6, var(--link))',
  'var(--chart-7, var(--ink-muted))',
  'var(--chart-8, var(--ink-subtle))',
];

/** Parse a rendered breakdown cell string into a finite number, handling grouping commas and currency/percent adornments. */
export function parseChartCellNumber(rawText: string): number | null {
  const trimmed = String(rawText ?? '').trim();
  if (!trimmed || trimmed === '—' || trimmed === '–' || /^null$/i.test(trimmed)) return null;
  const direct = readChartValue(trimmed);
  if (direct.value !== null) return direct.value;
  const cleaned = trimmed
    .replace(/[\u00a0\s]/g, '')
    .replace(/^[$€£¥₹+]+/, '')
    .replace(/%$/, '')
    .replace(/,/g, '');
  if (!cleaned || !/^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

/** True when a group label looks like a year, quarter, month, week, day, or ISO timestamp bucket. */
export function isTimeBucketLabel(label: string): boolean {
  return TIME_BUCKET_RE.test(String(label ?? '').trim());
}

function cleanHeaderName(th: Element): string {
  const raw = (th.querySelector('.th-sort')?.textContent ?? th.textContent ?? '').trim();
  return raw.replace(/\s*[↑↓]+$/, '').trim();
}

/** Extract plottable labels and numeric measures from a rendered Breakdown `<table>`. */
export function extractBreakdownSeries(tableEl: HTMLTableElement): BreakdownSeriesData | null {
  const ths = Array.from(tableEl.querySelectorAll('thead th'));
  const trs = Array.from(tableEl.querySelectorAll('tbody tr'));
  if (ths.length < 2 || trs.length === 0) return null;

  const headers = ths.map((th, i) => cleanHeaderName(th) || `col_${i}`);
  const matrix = trs.map((tr, idx) => {
    const rowAttr = tr.getAttribute('data-row');
    const rowIndex = rowAttr !== null && Number.isFinite(Number(rowAttr)) ? Number(rowAttr) : idx;
    const tds = Array.from(tr.querySelectorAll('td'));
    const cells = tds.map((td) => {
      const isNull = Boolean(td.querySelector('.null-value'));
      const text = isNull ? '' : (td.textContent ?? '').trim();
      return { text, num: isNull ? null : parseChartCellNumber(text) };
    });
    return { rowIndex, clickable: tr.classList.contains('clickable'), cells };
  });

  const numericCols: number[] = [];
  for (let c = 0; c < headers.length; c++) {
    let sawNonEmpty = false;
    let sawNum = false;
    let allNum = true;
    for (const row of matrix) {
      const cell = row.cells[c];
      if (!cell || !cell.text) continue;
      sawNonEmpty = true;
      if (cell.num !== null) sawNum = true;
      else allNum = false;
    }
    if (sawNonEmpty && sawNum && allNum) numericCols.push(c);
  }
  if (!numericCols.length) return null;

  let labelCols: number[];
  let measureCols: number[];
  if (numericCols.length === headers.length) {
    labelCols = [0];
    measureCols = numericCols.slice(1);
  } else {
    const numSet = new Set(numericCols);
    labelCols = headers.map((_, i) => i).filter((i) => !numSet.has(i));
    measureCols = numericCols;
  }
  if (!measureCols.length) return null;

  const measures = measureCols.map((c) => headers[c]);
  const labelHeader = labelCols.map((c) => headers[c]).join(' · ');
  const points: BreakdownPoint[] = matrix.map((row) => {
    const label =
      labelCols
        .map((c) => row.cells[c]?.text || '—')
        .join(' · ')
        .trim() || '—';
    const values: Record<string, number | null> = {};
    for (const c of measureCols) {
      values[headers[c]] = row.cells[c]?.num ?? null;
    }
    return { rowIndex: row.rowIndex, label, values };
  });

  const nonEmptyLabels = points.map((p) => p.label).filter((l) => l && l !== '—');
  const timeMatches = nonEmptyLabels.filter(isTimeBucketLabel).length;
  const isTimeSeries = nonEmptyLabels.length >= 2 && timeMatches / nonEmptyLabels.length >= 0.75;
  const defaultKind: BreakdownChartKind = isTimeSeries ? 'line' : 'bar';
  const drillable = matrix.some((r) => r.clickable);
  const signature = [
    headers.join('|'),
    points.length,
    points
      .slice(0, 6)
      .map((p) => `${p.label}=${measures.map((m) => p.values[m] ?? '').join(',')}`)
      .join(';'),
  ].join('::');

  return { labelHeader, measures, points, isTimeSeries, defaultKind, drillable, signature };
}

function svgEl<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number> = {}): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  return el;
}

function formatShare(value: number, total: number): string {
  if (total <= 0 || value < 0) return '';
  const pct = (value / total) * 100;
  return `${pct >= 10 || pct === 0 ? pct.toFixed(0) : pct.toFixed(1)}%`;
}

function truncateLabel(text: string, maxLen: number): string {
  return text.length > maxLen ? `${text.slice(0, maxLen - 1)}…` : text;
}

function orderedForLine(points: BreakdownPoint[], isTimeSeries: boolean): BreakdownPoint[] {
  if (!isTimeSeries || points.length < 2) return points;
  let descending = 0;
  let ascending = 0;
  for (let i = 1; i < points.length; i++) {
    if (points[i - 1].label > points[i].label) descending++;
    else if (points[i - 1].label < points[i].label) ascending++;
  }
  return descending > ascending && ascending === 0 ? [...points].reverse() : points;
}

export interface BreakdownChartState {
  kind: BreakdownChartKind | null;
  measure: string | null;
}

export interface MountBreakdownChartOptions {
  state: BreakdownChartState;
  onSelectRow: (rowIndex: number) => void;
}

/** Render or update an interactive Breakdown Chart inside `host` from `tableEl`. */
export function renderBreakdownChart(host: HTMLElement, data: BreakdownSeriesData, options: MountBreakdownChartOptions): void {
  const activeKind: BreakdownChartKind = options.state.kind ?? data.defaultKind;
  const activeMeasure = options.state.measure && data.measures.includes(options.state.measure) ? options.state.measure : data.measures[0];

  host.replaceChildren();
  host.setAttribute('role', 'region');
  host.setAttribute('aria-label', say('bdChartAriaLabel'));

  const toolbar = document.createElement('div');
  toolbar.className = 'wb-bd-chart-toolbar';

  const leftControls = document.createElement('div');
  leftControls.className = 'wb-bd-chart-controls';

  const seg = document.createElement('div');
  seg.className = 'wb-bd-chart-seg';
  seg.setAttribute('role', 'group');
  seg.setAttribute('aria-label', say('bdChartAriaLabel'));

  const kinds: Array<{ id: BreakdownChartKind; label: string }> = [
    { id: 'bar', label: say('bdChartKindBar') },
    { id: 'line', label: say('bdChartKindLine') },
    { id: 'donut', label: say('bdChartKindDonut') },
  ];
  for (const k of kinds) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `wb-bd-chart-seg-btn${activeKind === k.id ? ' active' : ''}`;
    btn.setAttribute('aria-pressed', String(activeKind === k.id));
    btn.textContent = k.label;
    btn.addEventListener('click', () => {
      options.state.kind = k.id;
      renderBreakdownChart(host, data, options);
    });
    seg.append(btn);
  }
  leftControls.append(seg);

  if (data.measures.length > 1) {
    const measureWrap = document.createElement('label');
    measureWrap.className = 'wb-bd-chart-measure';
    const labelSpan = document.createElement('span');
    labelSpan.textContent = say('bdChartMeasureLabel');
    const select = document.createElement('select');
    select.className = 'wb-bd-chart-select';
    select.setAttribute('aria-label', say('bdChartMeasureLabel'));
    for (const m of data.measures) {
      const opt = document.createElement('option');
      opt.value = m;
      opt.textContent = m;
      if (m === activeMeasure) opt.selected = true;
      select.append(opt);
    }
    select.addEventListener('change', () => {
      options.state.measure = select.value;
      renderBreakdownChart(host, data, options);
    });
    measureWrap.append(labelSpan, select);
    leftControls.append(measureWrap);
  }

  const readout = document.createElement('span');
  readout.className = 'wb-bd-chart-readout';
  const defaultHint = data.drillable ? say('bdChartClickHint') : activeMeasure;
  readout.textContent = defaultHint;

  toolbar.append(leftControls, readout);
  host.append(toolbar);

  const stage = document.createElement('div');
  stage.className = 'wb-bd-chart-stage';
  host.append(stage);

  const allValues = data.points.map((p) => p.values[activeMeasure]).filter((v): v is number => v !== null);
  const positiveSum = allValues.reduce((acc, v) => (v > 0 ? acc + v : acc), 0);

  const setReadout = (label: string, val: number | null) => {
    if (val === null) {
      readout.textContent = defaultHint;
      return;
    }
    const share = formatShare(val, positiveSum);
    readout.textContent = share
      ? say('bdChartReadout', { label, value: formatChartNumber(val), share })
      : say('bdChartReadoutSimple', { label, value: formatChartNumber(val) });
  };

  if (activeKind === 'bar') {
    const MAX_BARS = 14;
    const shown = data.points.slice(0, MAX_BARS);
    const vals = shown.map((p) => p.values[activeMeasure] ?? 0);
    const { min, max } = extentOf(vals, 0);
    const scale = valueScale({ min: Math.min(0, min), max: Math.max(0, max, min === max ? 1 : max) }, { intervals: 4 });
    const rowH = 26;
    const labelW = 160;
    const valueW = 76;
    const barX = labelW + 10;
    const barW = 420;
    const totalW = barX + barW + valueW + 10;
    const totalH = Math.max(rowH, shown.length * rowH + 6);
    const zeroAt = barX + scale.share(0) * barW;

    const svg = svgEl('svg', {
      class: 'wb-bd-chart-svg',
      viewBox: `0 0 ${totalW} ${totalH}`,
      role: 'img',
      'aria-label': `${activeMeasure} · ${data.labelHeader}`,
    });

    if (scale.min < 0 && scale.max > 0) {
      svg.append(svgEl('line', { x1: zeroAt, y1: 2, x2: zeroAt, y2: totalH - 4, class: 'wb-bd-chart-axis-line' }));
    }

    shown.forEach((pt, idx) => {
      const val = pt.values[activeMeasure];
      const y = idx * rowH + 3;
      const g = svgEl('g', {
        class: `wb-bd-chart-bar-row${data.drillable ? ' is-clickable' : ''}`,
        transform: `translate(0, ${y})`,
      });
      const titleEl = svgEl('title');
      titleEl.textContent = `${pt.label}: ${val !== null ? formatChartNumber(val) : '—'}`;
      g.append(titleEl);

      const labelText = svgEl('text', { x: 0, y: 15, class: 'wb-bd-chart-label' });
      labelText.textContent = truncateLabel(pt.label, 24);
      g.append(labelText);

      g.append(svgEl('rect', { x: barX, y: 4, width: barW, height: 14, rx: 3, class: 'wb-bd-chart-track' }));
      if (val !== null) {
        const valueAt = barX + scale.share(val) * barW;
        const span = val === 0 ? { start: zeroAt, length: 2 } : barSpan(valueAt, zeroAt, 3);
        g.append(
          svgEl('rect', {
            x: span.start,
            y: 4,
            width: span.length,
            height: 14,
            rx: 3,
            class: `wb-bd-chart-fill${val < 0 ? ' is-negative' : ''}`,
          }),
        );
      }
      const valText = svgEl('text', { x: barX + barW + 10, y: 15, class: 'wb-bd-chart-value' });
      valText.textContent = val !== null ? formatChartNumber(val) : '—';
      g.append(valText);

      g.addEventListener('mouseenter', () => setReadout(pt.label, val));
      g.addEventListener('mouseleave', () => setReadout('', null));
      if (data.drillable) {
        g.setAttribute('tabindex', '0');
        g.setAttribute('role', 'button');
        g.addEventListener('click', () => options.onSelectRow(pt.rowIndex));
        g.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter' || ev.key === ' ') {
            ev.preventDefault();
            options.onSelectRow(pt.rowIndex);
          }
        });
      }
      svg.append(g);
    });

    stage.append(svg);
    if (data.points.length > MAX_BARS) {
      const cap = document.createElement('p');
      cap.className = 'wb-bd-chart-caption';
      cap.textContent = say('bdChartShowingTop', { shown: MAX_BARS, total: data.points.length });
      stage.append(cap);
    }
    return;
  }

  if (activeKind === 'line') {
    const MAX_POINTS = 48;
    const ordered = orderedForLine(data.points.slice(0, MAX_POINTS), data.isTimeSeries);
    const plotted = ordered
      .map((pt, idx) => ({ pt, idx, val: pt.values[activeMeasure] }))
      .filter((p): p is { pt: BreakdownPoint; idx: number; val: number } => p.val !== null);

    const totalW = 680;
    const totalH = 196;
    const padTop = 14;
    const padBottom = 30;
    const padRight = 18;
    const vals = plotted.map((p) => p.val);
    const { min, max } = vals.length ? extentOf(vals, 0) : { min: 0, max: 1 };
    const scale = valueScale({ min: Math.min(0, min), max: Math.max(0, max, min === max ? 1 : max) }, { intervals: 4 });
    const yTickTexts = scale.levels.map((t) => formatChartNumber(t));
    const padLeft = Math.max(46, Math.min(84, Math.max(...yTickTexts.map((t) => estimateTextWidth(t, AXIS_CHAR_PX.dashboard, 12)))));
    const plotW = totalW - padLeft - padRight;
    const plotH = totalH - padTop - padBottom;
    const yFor = (v: number) => padTop + (1 - scale.share(v)) * plotH;
    const zeroY = yFor(Math.max(scale.min, Math.min(scale.max, 0)));

    const svg = svgEl('svg', {
      class: 'wb-bd-chart-svg',
      viewBox: `0 0 ${totalW} ${totalH}`,
      role: 'img',
      'aria-label': `${activeMeasure} · ${data.labelHeader}`,
    });

    for (const tick of scale.levels) {
      const ty = yFor(tick);
      svg.append(svgEl('line', { x1: padLeft, y1: ty, x2: padLeft + plotW, y2: ty, class: 'wb-bd-chart-grid' }));
      const lbl = svgEl('text', { x: padLeft - 8, y: ty + 3.5, 'text-anchor': 'end', class: 'wb-bd-chart-axis-text' });
      lbl.textContent = formatChartNumber(tick);
      svg.append(lbl);
    }

    const coords: Array<readonly [number, number]> = plotted.map((p) => [pointAlong(p.idx, ordered.length, padLeft, plotW), yFor(p.val)]);
    if (coords.length >= 2) {
      const dLine = linePath(coords, true);
      const dArea = areaPath(dLine, coords[0][0], coords[coords.length - 1][0], zeroY);
      svg.append(svgEl('path', { d: dArea, class: 'wb-bd-chart-area' }));
      svg.append(svgEl('path', { d: dLine, class: 'wb-bd-chart-line' }));
    }

    const xMarks = thinAxisLabels(ordered.length, (i) => pointAlong(i, ordered.length, padLeft, plotW), {
      text: (i) => truncateLabel(ordered[i].label, 14),
      width: (t) => estimateTextWidth(t, AXIS_CHAR_PX.dashboard, 8),
      gap: 10,
      anchor: (i) => (i === 0 ? 'start' : i === ordered.length - 1 ? 'end' : 'middle'),
    });
    for (const m of xMarks) {
      const x = pointAlong(m.index, ordered.length, padLeft, plotW);
      const lbl = svgEl('text', {
        x,
        y: totalH - 8,
        'text-anchor': m.anchor,
        class: 'wb-bd-chart-axis-text',
      });
      lbl.textContent = m.text;
      svg.append(lbl);
    }

    plotted.forEach((p, idx) => {
      const [cx, cy] = coords[idx];
      const dot = svgEl('circle', {
        cx,
        cy,
        r: plotted.length > 24 ? 3 : 4,
        class: `wb-bd-chart-dot${data.drillable ? ' is-clickable' : ''}`,
      });
      const titleEl = svgEl('title');
      titleEl.textContent = `${p.pt.label}: ${formatChartNumber(p.val)}`;
      dot.append(titleEl);
      dot.addEventListener('mouseenter', () => setReadout(p.pt.label, p.val));
      dot.addEventListener('mouseleave', () => setReadout('', null));
      if (data.drillable) {
        dot.setAttribute('tabindex', '0');
        dot.setAttribute('role', 'button');
        dot.addEventListener('click', () => options.onSelectRow(p.pt.rowIndex));
        dot.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter' || ev.key === ' ') {
            ev.preventDefault();
            options.onSelectRow(p.pt.rowIndex);
          }
        });
      }
      svg.append(dot);
    });

    stage.append(svg);
    if (data.points.length > MAX_POINTS) {
      const cap = document.createElement('p');
      cap.className = 'wb-bd-chart-caption';
      cap.textContent = say('bdChartShowingTop', { shown: MAX_POINTS, total: data.points.length });
      stage.append(cap);
    }
    return;
  }

  /* Donut chart */
  const positive = data.points
    .map((pt) => ({ pt, val: pt.values[activeMeasure] }))
    .filter((p): p is { pt: BreakdownPoint; val: number } => p.val !== null && p.val > 0)
    .sort((a, b) => b.val - a.val);

  if (!positive.length) {
    const empty = document.createElement('p');
    empty.className = 'wb-bd-chart-caption';
    empty.textContent = say('bdChartNoPositiveValues');
    stage.append(empty);
    return;
  }

  const MAX_SLICES = 7;
  const slices: Array<{ label: string; value: number; rowIndex: number | null }> = positive.slice(0, MAX_SLICES).map((p) => ({
    label: p.pt.label,
    value: p.val,
    rowIndex: p.pt.rowIndex,
  }));
  if (positive.length > MAX_SLICES) {
    const rest = positive.slice(MAX_SLICES);
    slices.push({
      label: say('bdChartOtherSlice', { count: rest.length }),
      value: rest.reduce((acc, p) => acc + p.val, 0),
      rowIndex: null,
    });
  }

  const total = slices.reduce((acc, s) => acc + s.value, 0);
  const size = 168;
  const cx = size / 2;
  const cy = size / 2;
  const radius = 62;
  const strokeWidth = 22;
  const circumference = 2 * Math.PI * radius;
  const arcs = donutArcs(
    slices.map((s) => s.value),
    circumference,
    2,
  );

  const layout = document.createElement('div');
  layout.className = 'wb-bd-donut-layout';

  const svg = svgEl('svg', {
    class: 'wb-bd-donut-svg',
    viewBox: `0 0 ${size} ${size}`,
    role: 'img',
    'aria-label': `${activeMeasure} · ${data.labelHeader}`,
  });

  svg.append(svgEl('circle', { cx, cy, r: radius, fill: 'none', 'stroke-width': strokeWidth, class: 'wb-bd-chart-track-ring' }));

  const legend = document.createElement('div');
  legend.className = 'wb-bd-donut-legend';

  slices.forEach((slice, idx) => {
    const arc = arcs[idx];
    if (!arc || arc.length <= 0) return;
    const color = CHART_COLORS[idx % CHART_COLORS.length];
    const canClick = data.drillable && slice.rowIndex !== null;
    const circle = svgEl('circle', {
      cx,
      cy,
      r: radius,
      fill: 'none',
      stroke: color,
      'stroke-width': strokeWidth,
      'stroke-dasharray': `${arc.length} ${circumference}`,
      'stroke-dashoffset': String(-arc.start),
      transform: `rotate(-90 ${cx} ${cy})`,
      class: `wb-bd-donut-slice${canClick ? ' is-clickable' : ''}`,
    });
    const titleEl = svgEl('title');
    titleEl.textContent = `${slice.label}: ${formatChartNumber(slice.value)} (${formatShare(slice.value, total)})`;
    circle.append(titleEl);
    circle.addEventListener('mouseenter', () => setReadout(slice.label, slice.value));
    circle.addEventListener('mouseleave', () => setReadout('', null));
    if (canClick && slice.rowIndex !== null) {
      const targetRow = slice.rowIndex;
      circle.addEventListener('click', () => options.onSelectRow(targetRow));
    }
    svg.append(circle);

    const item = document.createElement(canClick ? 'button' : 'div');
    if (canClick) {
      (item as HTMLButtonElement).type = 'button';
      const targetRow = slice.rowIndex!;
      item.addEventListener('click', () => options.onSelectRow(targetRow));
    }
    item.className = `wb-bd-donut-item${canClick ? ' is-clickable' : ''}`;
    item.addEventListener('mouseenter', () => setReadout(slice.label, slice.value));
    item.addEventListener('mouseleave', () => setReadout('', null));

    const swatch = document.createElement('span');
    swatch.className = 'wb-bd-donut-swatch';
    swatch.style.background = color;
    const nameEl = document.createElement('span');
    nameEl.className = 'wb-bd-donut-name';
    nameEl.textContent = slice.label;
    const statEl = document.createElement('span');
    statEl.className = 'wb-bd-donut-stat';
    statEl.textContent = `${formatChartNumber(slice.value)} · ${formatShare(slice.value, total)}`;
    item.append(swatch, nameEl, statEl);
    legend.append(item);
  });

  const centerVal = svgEl('text', { x: cx, y: cy + 2, 'text-anchor': 'middle', class: 'wb-bd-donut-total' });
  centerVal.textContent = formatChartNumber(total);
  const centerSub = svgEl('text', { x: cx, y: cy + 16, 'text-anchor': 'middle', class: 'wb-bd-donut-sub' });
  centerSub.textContent = say('bdChartTotalLabel');
  svg.append(centerVal, centerSub);

  layout.append(svg, legend);
  stage.append(layout);
}
