/**
 * What this schema will cost you — and how its tables connect.
 *
 * Unifies five read-only MCP diagnostics in one Workbench surface:
 *   1. Schema & perf (`lint`) — static catalog checks + 1-click index DDL
 *   2. Index & scan health (`perf`) — live index duplicates, scan hotspots, bloat, & stats SQL
 *   3. Data anomalies (`anomalies`) — relational row outliers + 1-click Walk rows
 *   4. Join paths (`path`) — shortest foreign-key walks, index coverage, & runnable query hints
 *   5. Environment drift (`diff`) — schema differences across sibling environments
 */
import { useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, breakdownView, currentEntry, findTable, go, state, tableView } from '@mistriwork/kit/client/core.js';
import { formatNumber } from '@mistriwork/kit/client/locale.js';
import { looksLikeBreakdown } from '@mistriwork/engine/shared/breakdowntext.js';
import type { DatabaseSchema, TableMeta } from '@mistriwork/engine/shared/schema.js';
import { Modal, type ModalHandle } from '@mistriwork/ui/Modal.js';
import { Tabs, type TabItem } from '@mistriwork/ui/Tabs.js';
import { barSpan, extentOf, formatChartNumber, valueScale } from '@mistriwork/ui/charts/core.js';
import { enrichConnectionsWithEnvironments, type EnvironmentTier } from '../../shared/environments.js';
import { suggestRelationships } from '../../shared/relationshipSuggestions.js';
import type { ForeignKeyPath } from '../../shared/path.js';
import { say } from '../copy/workbench/components/ShapeCheck.js';
import './ShapeCheck.css';

export type ShapeTab = 'lint' | 'perf' | 'anomalies' | 'paths' | 'drift';

interface Finding {
  table: string;
  rule: string;
  severity: 'high' | 'medium' | 'low';
  columns?: string[];
  message: string;
  why?: string;
}
interface LintResult {
  findings?: Finding[];
  rules?: Record<string, { why?: string }>;
  counts?: { high: number; medium: number; low: number };
}
interface PerfFindingItem extends Finding {
  index?: string;
  coveredBy?: string;
  bytes?: number;
  approxRows?: number;
  suggestedSql?: string;
}
interface PoolRoleItem {
  role: string;
  replica?: number;
  pooler: string;
  size: number;
  open: number | null;
  inUse: number;
  waiting: number;
  saturated: boolean;
  checkouts: number;
  queued: number;
  timedOut: number;
  failed: number;
}
interface PerfResult {
  scannedTables?: number;
  pool?: PoolRoleItem[];
  findings?: PerfFindingItem[];
  rules?: Record<string, { why?: string }>;
  counts?: { high: number; medium: number; low: number };
}
interface AnomalyFinding extends Finding {
  rows?: number;
  query?: string;
}
interface AnomalyResult {
  scannedTables?: number;
  findings?: AnomalyFinding[];
  rules?: Record<string, { why?: string }>;
  counts?: { high: number; medium: number; low: number };
}
interface PathToolResult {
  from?: string;
  to?: string;
  connected?: boolean;
  paths?: ForeignKeyPath[];
}
interface TableDiffItem {
  table: string;
  onlyIn?: 'left' | 'right';
  columnsOnlyLeft?: string[];
  columnsOnlyRight?: string[];
  changed?: Array<{ column: string; what: string; left: string; right: string }>;
  keysOnlyLeft?: string[];
  keysOnlyRight?: string[];
  deleteRuleChanged?: Array<{ key: string; left: string; right: string }>;
}
interface DiffResult {
  from?: string;
  to?: string;
  same?: boolean;
  tables?: TableDiffItem[];
}
interface ShapeConn {
  id: string;
  name?: string;
  database?: string;
  env?: string;
  tier?: EnvironmentTier;
  redactsRows?: boolean;
}

function quoteIdent(ident: string): string {
  return /^[a-z_][a-z0-9_]*$/.test(ident) ? ident : `"${ident.replace(/"/g, '""')}"`;
}

function qualifiedTableName(meta: TableMeta | undefined, fallback: string): string {
  const baseName = meta?.name ?? fallback;
  return meta?.schema && meta.schema !== 'public' && meta.schema !== 'main'
    ? `${quoteIdent(meta.schema)}.${quoteIdent(baseName)}`
    : quoteIdent(baseName);
}

function buildJoinSqlForPath(path: ForeignKeyPath, tables: TableMeta[]): string | null {
  if (!path.hops.length) return null;
  const byId = new Map(tables.map((t) => [t.id, t]));
  const startId = path.hops[0].from;
  const lines = [
    ['SELECT', `t0.*, t${path.hops.length}.*`].join(' '),
    ['FROM', qualifiedTableName(byId.get(startId), startId), 't0'].join(' '),
  ];
  for (let i = 0; i < path.hops.length; i++) {
    const hop = path.hops[i];
    const nextTable = qualifiedTableName(byId.get(hop.to), hop.to);
    const leftAlias = `t${i}`;
    const rightAlias = `t${i + 1}`;
    const pairs = hop.via.map((viaCol, cIdx) => {
      const targetCol = hop.targetColumns[cIdx] ?? hop.targetColumns[0] ?? 'id';
      return hop.direction === 'to-one'
        ? `${leftAlias}.${quoteIdent(viaCol)} = ${rightAlias}.${quoteIdent(targetCol)}`
        : `${leftAlias}.${quoteIdent(targetCol)} = ${rightAlias}.${quoteIdent(viaCol)}`;
    });
    lines.push(['JOIN', nextTable, rightAlias, 'ON', pairs.join(' AND ')].join(' '));
  }
  lines.push(['LIMIT', '50;'].join(' '));
  return lines.join('\n');
}

function badgeToneFor(counts: { high: number; medium: number; low: number }): string {
  if (counts.high > 0) return ' tone-high';
  if (counts.medium > 0) return ' tone-medium';
  return '';
}

function indexDdlFor(tableMeta: TableMeta | undefined, finding: Finding): string | null {
  if (finding.rule !== 'unindexed-foreign-key' && finding.rule !== 'unindexed-fk') return null;
  let cols = finding.columns?.filter(Boolean) ?? [];
  if (!cols.length) {
    const inferred = /^([a-zA-Z_][a-zA-Z0-9_]*)\s+(?:→|has no index)/.exec(finding.message);
    if (inferred) cols = [inferred[1]];
  }
  if (!cols.length) return null;
  const baseName = tableMeta?.name ?? finding.table;
  const qualified = qualifiedTableName(tableMeta, finding.table);
  const idxName = `idx_${baseName.replace(/[^a-zA-Z0-9_]/g, '_')}_${cols.join('_').replace(/[^a-zA-Z0-9_]/g, '_')}`;
  return `CREATE INDEX ${quoteIdent(idxName)} ON ${qualified} (${cols.map(quoteIdent).join(', ')});`;
}

interface DiagnosticBarRow {
  label: string;
  value: number;
  display?: string;
  tone: 'high' | 'medium' | 'low';
}

function DiagnosticBars({ heading, rows }: { heading: string; rows: DiagnosticBarRow[] }) {
  const top = rows.filter((r) => r.value > 0).slice(0, 6);
  if (!top.length) return null;
  const { min, max } = extentOf(
    top.map((r) => r.value),
    0,
  );
  const scale = valueScale({ min: Math.min(0, min), max: Math.max(max, 1) }, { intervals: 4 });
  const rowH = 22;
  const labelW = 148;
  const valueW = 64;
  const barX = labelW + 8;
  const barW = 320;
  const totalW = barX + barW + valueW + 8;
  const totalH = top.length * rowH;
  const zeroAt = barX + scale.share(0) * barW;
  return (
    <div className="shape-diag-chart" role="figure" aria-label={heading}>
      <p className="shape-diag-chart-head">{heading}</p>
      <svg className="shape-diag-chart-svg" viewBox={`0 0 ${totalW} ${totalH}`} role="img" aria-label={heading}>
        {top.map((row, idx) => {
          const y = idx * rowH;
          const valueAt = barX + scale.share(row.value) * barW;
          const span = barSpan(valueAt, zeroAt, 3);
          const shortLabel = row.label.length > 22 ? `${row.label.slice(0, 21)}…` : row.label;
          return (
            <g key={`${row.label}:${idx}`} transform={`translate(0, ${y})`}>
              <text x={0} y={14} className="shape-diag-bar-label">
                {shortLabel}
              </text>
              <rect x={barX} y={5} width={barW} height={10} rx={3} className="shape-diag-bar-track" />
              <rect x={span.start} y={5} width={span.length} height={10} rx={3} className={`shape-diag-bar-fill tone-${row.tone}`} />
              <text x={barX + barW + 8} y={14} className="shape-diag-bar-value">
                {row.display ?? formatChartNumber(row.value)}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

function PoolHealthPanel({ roles }: { roles: PoolRoleItem[] }) {
  if (!roles.length) return null;
  const anySaturated = roles.some((r) => r.saturated || r.timedOut > 0);
  return (
    <section className="shape-pool-card" aria-label={say('poolHeading')}>
      <div className="shape-pool-card-head">
        <p className="shape-pool-card-title">{say('poolHeading')}</p>
        <span className={`shape-hop-status ${anySaturated ? 'is-unindexed' : 'is-indexed'}`}>
          {anySaturated ? say('poolSaturatedBadge') : say('poolHealthyBadge')}
        </span>
      </div>
      <div className="shape-pool-list">
        {roles.map((r) => {
          const roleLabel = r.replica !== undefined ? `${r.role}#${r.replica}` : r.role;
          const cap = Math.max(1, r.size);
          const meterW = 240;
          const share = Math.min(1, Math.max(0, r.inUse / cap));
          const span = r.inUse > 0 ? barSpan(share * meterW, 0, 3) : { start: 0, length: 0 };
          const tone: 'high' | 'medium' | 'low' = r.saturated || r.timedOut > 0 ? 'high' : r.waiting > 0 || share >= 0.8 ? 'medium' : 'low';
          return (
            <div key={roleLabel} className="shape-pool-row">
              <div className="shape-pool-row-top">
                <span className="shape-pool-role">
                  <span>{roleLabel}</span>
                  {r.pooler && r.pooler !== 'none' ? <span className="shape-pool-mode">{r.pooler}</span> : null}
                </span>
                <span className="shape-pool-stats">
                  <span>{say('poolUsageStat', { inUse: formatNumber(r.inUse), size: formatNumber(r.size) })}</span>
                  {r.waiting > 0 ? (
                    <span className="shape-pool-stat-warn">{say('poolWaitingStat', { count: formatNumber(r.waiting) })}</span>
                  ) : null}
                  {r.queued > 0 ? <span>{say('poolQueuedStat', { count: formatNumber(r.queued) })}</span> : null}
                  {r.timedOut > 0 ? (
                    <span className="shape-pool-stat-warn">{say('poolTimedOutStat', { count: formatNumber(r.timedOut) })}</span>
                  ) : null}
                  <span>{say('poolCheckoutsStat', { count: formatNumber(r.checkouts) })}</span>
                </span>
              </div>
              <svg className="shape-pool-meter" viewBox={`0 0 ${meterW} 8`} preserveAspectRatio="none" aria-hidden="true">
                <rect x={0} y={1} width={meterW} height={6} rx={3} className="shape-diag-bar-track" />
                {span.length > 0 ? (
                  <rect x={span.start} y={1} width={span.length} height={6} rx={3} className={`shape-diag-bar-fill tone-${tone}`} />
                ) : null}
              </svg>
            </div>
          );
        })}
      </div>
    </section>
  );
}

export function ShapeCheckDialog({ onClose, initialTab = 'lint' }: { onClose: () => void; initialTab?: ShapeTab }) {
  const dialog = useRef<ModalHandle>(null);
  const [tab, setTab] = useState<ShapeTab>(initialTab);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const appState = state as {
    activeConnection?: string;
    connections?: ShapeConn[];
    schema?: Pick<DatabaseSchema, 'tables' | 'foreignKeys'>;
  };
  const activeId = appState.activeConnection ?? '';
  const schemaTables = appState.schema?.tables ?? [];
  const schema = appState.schema;
  const suggestions = useMemo(() => (schema?.foreignKeys && tab === 'lint' ? suggestRelationships(schema) : []), [schema, tab]);
  const topEntry = currentEntry() as { table?: string } | undefined;
  const defaultFrom = (topEntry?.table && schemaTables.find((t) => t.id === topEntry.table)?.id) ?? schemaTables[0]?.id ?? '';
  const defaultTo = schemaTables.find((t) => t.id !== defaultFrom)?.id ?? schemaTables[1]?.id ?? defaultFrom;

  const [selectedFrom, setSelectedFrom] = useState<string | null>(null);
  const [selectedTo, setSelectedTo] = useState<string | null>(null);
  const fromTable = (selectedFrom && schemaTables.some((t) => t.id === selectedFrom) ? selectedFrom : defaultFrom) ?? '';
  const toTable = (selectedTo && schemaTables.some((t) => t.id === selectedTo) ? selectedTo : defaultTo) ?? '';

  const enriched = enrichConnectionsWithEnvironments((appState.connections ?? []).map((c) => ({ ...c, name: c.name ?? c.id })));
  const activeConn = enriched.find((c) => c.id === activeId);
  const siblingsFirst = [
    ...enriched.filter((c) => c.id !== activeId && activeConn && c.database.toLowerCase() === activeConn.database.toLowerCase()),
    ...enriched.filter((c) => c.id !== activeId && (!activeConn || c.database.toLowerCase() !== activeConn.database.toLowerCase())),
  ];
  const [selectedCompare, setSelectedCompare] = useState<string | null>(null);
  const compareTarget = siblingsFirst.find((c) => c.id === selectedCompare) ?? siblingsFirst[0];

  const callShapeTool = async <T,>(name: string, args: Record<string, unknown>): Promise<{ structuredContent?: T }> => {
    const res = (await api('/api/agent/call', { name, arguments: args })) as {
      isError?: boolean;
      content?: Array<{ text?: string }>;
      structuredContent?: T;
    };
    if (res?.isError) {
      throw new Error(
        res.content
          ?.map((c) => c.text)
          .filter(Boolean)
          .join(' ') || `${name} failed.`,
      );
    }
    return res;
  };

  /* `all: true` because this is the panel, not an agent's first orientation:
     the tool samples five findings per rule by default, right for an agent
     spending context, wrong for a person who opened a list to read it. */
  const lint = useQuery<{ structuredContent?: LintResult }>({
    queryKey: ['lint', activeId],
    queryFn: () => callShapeTool<LintResult>('lint', { all: true }),
    enabled: tab === 'lint',
    staleTime: 0,
  });

  const perf = useQuery<{ structuredContent?: PerfResult }>({
    queryKey: ['perf', activeId],
    queryFn: () => callShapeTool<PerfResult>('perf', { all: true }),
    enabled: tab === 'perf',
    staleTime: 0,
  });

  const anomalies = useQuery<{ structuredContent?: AnomalyResult }>({
    queryKey: ['anomalies', activeId],
    queryFn: () => callShapeTool<AnomalyResult>('anomalies', { all: true }),
    enabled: tab === 'anomalies',
    staleTime: 0,
  });

  const pathQuery = useQuery<{ structuredContent?: PathToolResult }>({
    queryKey: ['shape-path', activeId, fromTable, toTable],
    queryFn: () => callShapeTool<PathToolResult>('path', { from: fromTable, to: toTable }),
    enabled: tab === 'paths' && Boolean(fromTable && toTable && fromTable !== toTable),
    staleTime: 0,
  });

  const drift = useQuery<{ structuredContent?: DiffResult }>({
    queryKey: ['shape-diff', activeId, compareTarget?.id ?? ''],
    queryFn: () => callShapeTool<DiffResult>('diff', { to: compareTarget!.id }),
    enabled: tab === 'drift' && Boolean(compareTarget),
    staleTime: 0,
  });

  const close = () => dialog.current?.close();

  const copySql = async (key: string, sqlText: string) => {
    try {
      await navigator.clipboard?.writeText(sqlText);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1500);
    } catch {
      /* Clipboard unavailable. */
    }
  };

  const walkQueryHint = (rawQuery: string) => {
    const trimmed = rawQuery.trim();
    if (!trimmed) return;
    const head = trimmed.split(/\s+/)[0];
    const target = (findTable(head) as TableMeta | undefined)?.id ?? head;
    close();
    const entry = looksLikeBreakdown(trimmed)
      ? (breakdownView as (t: string, q?: string) => unknown)(target, trimmed)
      : (tableView as (t: string, q?: string) => unknown)(target, trimmed);
    go(entry, 'reset');
  };

  const groupFindings = <T extends Finding>(list: T[]) => {
    const map = new Map<string, T[]>();
    for (const f of list) map.set(f.table, [...(map.get(f.table) ?? []), f]);
    return [...map];
  };
  const byRule = <T extends Finding>(list: T[]) => {
    const groups = new Map<string, T[]>();
    for (const f of list) groups.set(f.rule, [...(groups.get(f.rule) ?? []), f]);
    return [...groups];
  };

  const result = lint.data?.structuredContent ?? {};
  const findings = result.findings ?? [];
  const rules = result.rules ?? {};
  const counts = result.counts ?? { high: 0, medium: 0, low: 0 };

  const perfResult = perf.data?.structuredContent ?? {};
  const perfPool = perfResult.pool ?? [];
  const perfList = perfResult.findings ?? [];
  const perfRules = perfResult.rules ?? {};
  const perfCounts = perfResult.counts ?? { high: 0, medium: 0, low: 0 };

  const anomalyResult = anomalies.data?.structuredContent ?? {};
  const anomalyList = anomalyResult.findings ?? [];
  const anomalyRules = anomalyResult.rules ?? {};
  const anomalyCounts = anomalyResult.counts ?? { high: 0, medium: 0, low: 0 };

  const pathResult = pathQuery.data?.structuredContent ?? {};
  const pathsList = pathResult.paths ?? [];

  const diffResult = drift.data?.structuredContent ?? {};
  const diffTables = diffResult.tables ?? [];
  const compareLabel = compareTarget ? (compareTarget.env ? `${compareTarget.database}@${compareTarget.env}` : compareTarget.name) : '';

  const openSqlInEditor = (sqlText: string) => {
    close();
    void import('../sql.js').then((m) => m.openSql(sqlText));
  };

  return (
    <Modal className="shape-check-dialog shape-check" ref={dialog} onClose={onClose} ariaLabel={say('checkTheShape')} plain backdrop>
      <div className="shape-dialog-head">
        <div className="shape-dialog-title-row">
          <h2>{say('checkTheShape')}</h2>
          {activeConn ? (
            <span className={`env-pill compact tone-${activeConn.tier}`}>
              <span className="env-pill-dot" aria-hidden="true" />
              <span>{activeConn.env ? `${activeConn.database}@${activeConn.env}` : activeConn.name}</span>
            </span>
          ) : null}
          {activeConn?.redactsRows ? <span className="conn-badge">{say('maskedBadge')}</span> : null}
        </div>
        <button type="button" className="shape-dialog-close" aria-label={say('common.close')} onClick={close}>
          ×
        </button>
      </div>

      <Tabs<ShapeTab>
        className="shape-check-tabs"
        variant="underline"
        ariaLabel={say('tabsAriaLabel')}
        value={tab}
        onValueChange={(next) => setTab(next)}
        tabs={
          [
            {
              value: 'lint',
              label: say('tabSchemaPerf'),
              count: lint.isSuccess ? (
                <span aria-hidden="true" className={`shape-tab-badge${badgeToneFor(counts)}`}>
                  {findings.length}
                </span>
              ) : undefined,
            },
            {
              value: 'perf',
              label: say('tabLivePerf'),
              count: perf.isSuccess ? (
                <span aria-hidden="true" className={`shape-tab-badge${badgeToneFor(perfCounts)}`}>
                  {perfList.length}
                </span>
              ) : undefined,
            },
            {
              value: 'anomalies',
              label: say('tabAnomalies'),
              count: anomalies.isSuccess ? (
                <span aria-hidden="true" className={`shape-tab-badge${badgeToneFor(anomalyCounts)}`}>
                  {anomalyList.length}
                </span>
              ) : undefined,
            },
            {
              value: 'paths',
              label: say('tabJoinPaths'),
            },
            ...(siblingsFirst.length > 0
              ? [
                  {
                    value: 'drift' as const,
                    label: say('tabEnvDrift'),
                    count: drift.isSuccess ? (
                      <span aria-hidden="true" className={`shape-tab-badge${diffTables.length > 0 ? ' tone-medium' : ''}`}>
                        {diffTables.length}
                      </span>
                    ) : undefined,
                  },
                ]
              : []),
          ] as TabItem<ShapeTab>[]
        }
      />

      <div className="shape-dialog-body">
        {tab === 'lint' && lint.isPending ? (
          <p className="loading">{say('readingTheCatalog')}</p>
        ) : tab === 'lint' && lint.isError ? (
          <p className="note">{(lint.error as Error).message}</p>
        ) : tab === 'lint' ? (
          <>
            <p className="find-note">
              <span>
                {findings.length
                  ? say('highMediumLowRead', { high: counts.high, medium: counts.medium, low: counts.low })
                  : say('nothingToReportNoMissing')}
              </span>
            </p>
            {suggestions.length > 0 && (
              <details className="shape-suggestions">
                <summary>{say('possibleLinks', { count: suggestions.length })}</summary>
                <p>{say('possibleLinksWhy')}</p>
                <ul>
                  {suggestions.slice(0, 50).map(({ source, column, target, key, type }) => (
                    <li key={JSON.stringify([source, column])}>
                      <code>
                        {source}.{column}
                      </code>{' '}
                      →{' '}
                      <code>
                        {target}.{key}
                      </code>
                      <span>{say('possibleLinkType', { type })}</span>
                    </li>
                  ))}
                </ul>
                {suggestions.length > 50 && <p>{say('possibleLinksCapped')}</p>}
              </details>
            )}
            {groupFindings(findings).map(([table, list]) => {
              const meta = findTable(table) as TableMeta | undefined;
              return (
                <div key={table} className="shape-check-group">
                  {/* Every finding is about a table, and the useful next move is looking at it. */}
                  <div className="shape-check-group-head">
                    <button
                      type="button"
                      className="shape-check-table"
                      title={say('openTable', { table })}
                      onClick={() => {
                        close();
                        go(tableView(meta?.id ?? table), 'reset');
                      }}
                    >
                      <span>{meta?.name ?? table}</span>
                      <span className="shape-check-count">{`${list.length}`}</span>
                    </button>
                    {meta?.approxRows !== undefined ? (
                      <span className="shape-check-approx">{say('approxRowsTag', { rows: formatNumber(meta.approxRows) })}</span>
                    ) : null}
                  </div>
                  {byRule(list).map(([rule, found]) => (
                    <div key={rule} className={`shape-check-rule-group tone-${found[0].severity ?? 'low'}`}>
                      <p className="shape-check-why">
                        <span className="shape-check-rule">{rule}</span>
                        <span>{rules[rule]?.why ?? found[0].why ?? ''}</span>
                      </p>
                      {found.map((finding, i) => {
                        const ddl = indexDdlFor(meta, finding);
                        const key = `${table}:${rule}:${i}`;
                        return (
                          <div key={i} className="shape-check-item-block">
                            <div className="shape-check-item shape-check-item-row">
                              <span>{finding.message}</span>
                            </div>
                            {ddl ? (
                              <div className="shape-check-sql-box">
                                <code className="shape-check-sql-code">{ddl}</code>
                                <div className="shape-check-btn-group">
                                  <button
                                    type="button"
                                    className="shape-check-inline-btn"
                                    title={ddl}
                                    onClick={() => void copySql(key, ddl)}
                                  >
                                    {copiedKey === key ? say('copiedIndexSql') : say('copyIndexSql')}
                                  </button>
                                  <button type="button" className="shape-check-inline-btn" onClick={() => openSqlInEditor(ddl)}>
                                    {say('openInSql')}
                                  </button>
                                </div>
                              </div>
                            ) : null}
                          </div>
                        );
                      })}
                    </div>
                  ))}
                </div>
              );
            })}
          </>
        ) : tab === 'perf' ? (
          perf.isPending ? (
            <p className="loading">{say('scanningPerfStats')}</p>
          ) : perf.isError ? (
            <p className="note">{(perf.error as Error).message}</p>
          ) : (
            <>
              <p className="find-note">
                <span>
                  {perfList.length
                    ? say('perfSummary', {
                        high: perfCounts.high,
                        medium: perfCounts.medium,
                        low: perfCounts.low,
                        tables: formatNumber(perfResult.scannedTables ?? 0),
                      })
                    : say('noPerfFindings')}
                </span>
              </p>
              {perfPool.length > 0 ? <PoolHealthPanel roles={perfPool} /> : null}
              {perfList.length > 0 ? (
                <DiagnosticBars
                  heading={say('perfChartHeading')}
                  rows={groupFindings(perfList)
                    .map(([table, list]) => {
                      const isStaticGroup = table.startsWith('(');
                      const meta = isStaticGroup ? undefined : (findTable(table) as TableMeta | undefined);
                      const maxRows = Math.max(
                        0,
                        meta?.approxRows ?? 0,
                        ...list.map((f) => (typeof f.approxRows === 'number' ? f.approxRows : 0)),
                      );
                      const maxBytes = Math.max(0, ...list.map((f) => (typeof f.bytes === 'number' ? f.bytes : 0)));
                      const tone: 'high' | 'medium' | 'low' = list.some((f) => f.severity === 'high')
                        ? 'high'
                        : list.some((f) => f.severity === 'medium')
                          ? 'medium'
                          : 'low';
                      const value = maxRows > 0 ? maxRows : maxBytes > 0 ? maxBytes : list.length;
                      return { label: meta?.name ?? table, value, tone };
                    })
                    .sort((a, b) => b.value - a.value)}
                />
              ) : null}
              {groupFindings(perfList).map(([table, list]) => {
                const isStaticGroup = table.startsWith('(');
                const meta = isStaticGroup ? undefined : (findTable(table) as TableMeta | undefined);
                const approx = meta?.approxRows ?? list.find((f) => f.approxRows !== undefined)?.approxRows;
                return (
                  <div key={table} className="shape-check-group">
                    <div className="shape-check-group-head">
                      {isStaticGroup ? (
                        <span className="shape-check-table is-static">
                          <span>{table}</span>
                          <span className="shape-check-count">{`${list.length}`}</span>
                        </span>
                      ) : (
                        <button
                          type="button"
                          className="shape-check-table"
                          title={say('openTable', { table })}
                          onClick={() => {
                            close();
                            go(tableView(meta?.id ?? table), 'reset');
                          }}
                        >
                          <span>{meta?.name ?? table}</span>
                          <span className="shape-check-count">{`${list.length}`}</span>
                        </button>
                      )}
                      {approx !== undefined ? (
                        <span className="shape-check-approx">{say('approxRowsTag', { rows: formatNumber(approx) })}</span>
                      ) : null}
                    </div>
                    {byRule(list).map(([rule, found]) => (
                      <div key={rule} className={`shape-check-rule-group tone-${found[0].severity ?? 'low'}`}>
                        <p className="shape-check-why">
                          <span className="shape-check-rule">{rule}</span>
                          <span>{perfRules[rule]?.why ?? found[0].why ?? ''}</span>
                        </p>
                        {found.map((finding, i) => {
                          const sqlText = finding.suggestedSql;
                          const key = `perf:${table}:${rule}:${i}`;
                          return (
                            <div key={i} className="shape-check-item-block">
                              <div className="shape-check-item shape-check-item-row">
                                <span>{finding.message}</span>
                              </div>
                              {sqlText ? (
                                <div className="shape-check-sql-box">
                                  <code className="shape-check-sql-code">{sqlText}</code>
                                  <div className="shape-check-btn-group">
                                    <button
                                      type="button"
                                      className="shape-check-inline-btn"
                                      title={sqlText}
                                      onClick={() => void copySql(key, sqlText)}
                                    >
                                      {copiedKey === key ? say('copiedIndexSql') : say('copySql')}
                                    </button>
                                    <button type="button" className="shape-check-inline-btn" onClick={() => openSqlInEditor(sqlText)}>
                                      {say('openInSql')}
                                    </button>
                                  </div>
                                </div>
                              ) : null}
                            </div>
                          );
                        })}
                      </div>
                    ))}
                  </div>
                );
              })}
            </>
          )
        ) : tab === 'anomalies' ? (
          anomalies.isPending ? (
            <p className="loading">{say('scanningDataAnomalies')}</p>
          ) : anomalies.isError ? (
            <p className="note">{(anomalies.error as Error).message}</p>
          ) : (
            <>
              <p className="find-note">
                <span>
                  {anomalyList.length
                    ? say('anomaliesSummary', {
                        high: anomalyCounts.high,
                        medium: anomalyCounts.medium,
                        low: anomalyCounts.low,
                        tables: formatNumber(anomalyResult.scannedTables ?? 0),
                      })
                    : say('noAnomaliesFound')}
                </span>
              </p>
              {anomalyList.some((f) => typeof f.rows === 'number' && f.rows > 0) ? (
                <DiagnosticBars
                  heading={say('anomaliesChartHeading')}
                  rows={[...anomalyList]
                    .filter((f) => typeof f.rows === 'number' && f.rows > 0)
                    .sort((a, b) => (b.rows ?? 0) - (a.rows ?? 0))
                    .map((f) => ({
                      label: `${f.table} · ${f.rule}`,
                      value: f.rows ?? 0,
                      tone: f.severity ?? 'low',
                    }))}
                />
              ) : null}
              {groupFindings(anomalyList).map(([table, list]) => {
                const meta = findTable(table) as TableMeta | undefined;
                return (
                  <div key={table} className="shape-check-group">
                    <button
                      type="button"
                      className="shape-check-table"
                      title={say('openTable', { table })}
                      onClick={() => {
                        close();
                        go(tableView(meta?.id ?? table), 'reset');
                      }}
                    >
                      <span>{meta?.name ?? table}</span>
                      <span className="shape-check-count">{`${list.length}`}</span>
                    </button>
                    {byRule(list).map(([rule, found]) => (
                      <div key={rule} className={`shape-check-rule-group tone-${found[0].severity ?? 'low'}`}>
                        <p className="shape-check-why">
                          <span className="shape-check-rule">{rule}</span>
                          <span>{anomalyRules[rule]?.why ?? found[0].why ?? ''}</span>
                        </p>
                        {found.map((finding, i) => (
                          <div key={i} className="shape-check-item shape-check-item-row">
                            <span>{finding.message}</span>
                            {finding.query ? (
                              <button type="button" className="shape-check-inline-btn" onClick={() => walkQueryHint(finding.query!)}>
                                {say('walkRows')}
                              </button>
                            ) : null}
                          </div>
                        ))}
                      </div>
                    ))}
                  </div>
                );
              })}
            </>
          )
        ) : tab === 'paths' ? (
          schemaTables.length < 2 ? (
            <p className="find-note">{say('needTwoTablesForPath')}</p>
          ) : (
            <>
              <div className="shape-check-path-bar">
                <label className="shape-check-path-field">
                  <span>{say('pathFromLabel')}</span>
                  <select
                    className="shape-check-path-select"
                    aria-label={say('pathFromLabel')}
                    value={fromTable}
                    onChange={(e) => setSelectedFrom(e.currentTarget.value)}
                  >
                    {schemaTables.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.id}
                      </option>
                    ))}
                  </select>
                </label>
                <button
                  type="button"
                  className="shape-check-inline-btn"
                  title={say('swapTablesTitle')}
                  onClick={() => {
                    setSelectedFrom(toTable);
                    setSelectedTo(fromTable);
                  }}
                >
                  {say('swapTables')}
                </button>
                <label className="shape-check-path-field">
                  <span>{say('pathToLabel')}</span>
                  <select
                    className="shape-check-path-select"
                    aria-label={say('pathToLabel')}
                    value={toTable}
                    onChange={(e) => setSelectedTo(e.currentTarget.value)}
                  >
                    {schemaTables.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.id}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              {fromTable === toTable ? (
                <p className="find-note">{say('selectDifferentTables')}</p>
              ) : pathQuery.isPending ? (
                <p className="loading">{say('findingPaths')}</p>
              ) : pathQuery.isError ? (
                <p className="note">{(pathQuery.error as Error).message}</p>
              ) : !pathsList.length ? (
                <p className="find-note">{say('noPathsFound', { from: fromTable, to: toTable })}</p>
              ) : (
                <>
                  <p className="find-note">{say('pathsSummary', { count: pathsList.length, from: fromTable, to: toTable })}</p>
                  {pathsList.map((p, idx) => {
                    const joinSql = buildJoinSqlForPath(p, schemaTables);
                    const joinKey = `join-sql:${idx}`;
                    return (
                      <div key={idx} className="shape-check-group">
                        <div className={`shape-check-rule-group tone-${p.unindexedHops > 0 ? 'medium' : 'low'}`}>
                          <div className="shape-check-path-head">
                            <div className="shape-check-path-badges">
                              <span className="conn-badge">{say('hopsBadge', { count: p.length })}</span>
                              {p.unindexedHops > 0 ? (
                                <span className="shape-hop-status is-unindexed">
                                  {say('unindexedHopsBadge', { count: p.unindexedHops })}
                                </span>
                              ) : (
                                <span className="shape-hop-status is-indexed">{say('allHopsIndexed')}</span>
                              )}
                            </div>
                            <div className="shape-check-btn-group">
                              {p.queryHint ? (
                                <button type="button" className="shape-check-inline-btn" onClick={() => walkQueryHint(p.queryHint!)}>
                                  {say('walkRows')}
                                </button>
                              ) : null}
                              {joinSql ? (
                                <>
                                  <button
                                    type="button"
                                    className="shape-check-inline-btn"
                                    title={joinSql}
                                    onClick={() => void copySql(joinKey, joinSql)}
                                  >
                                    {copiedKey === joinKey ? say('copiedJoinSql') : say('copyJoinSql')}
                                  </button>
                                  <button type="button" className="shape-check-inline-btn" onClick={() => openSqlInEditor(joinSql)}>
                                    {say('openInSql')}
                                  </button>
                                </>
                              ) : null}
                            </div>
                          </div>
                          {p.queryHint ? <pre className="shape-check-query-hint">{p.queryHint}</pre> : null}
                          <div className="shape-check-hop-list">
                            {p.hops.map((hop, hIdx) => {
                              const hopKey = `path:${idx}:${hIdx}`;
                              return (
                                <div key={hIdx} className="shape-check-hop">
                                  <div className="shape-check-hop-main">
                                    <span className="shape-hop-table">{hop.from}</span>
                                    <span className="conn-badge">{hop.direction === 'to-one' ? say('hopToOne') : say('hopToMany')}</span>
                                    <span className="shape-hop-table">{hop.to}</span>
                                    <span className="shape-hop-via">{`(${hop.via.join(', ')})`}</span>
                                    {hop.scannedApproxRows !== undefined ? (
                                      <span className="shape-check-approx">
                                        {say('approxRowsTag', { rows: formatNumber(hop.scannedApproxRows) })}
                                      </span>
                                    ) : null}
                                    {hop.indexed === false ? (
                                      <span className="shape-hop-status is-unindexed">{say('unindexedBadge')}</span>
                                    ) : hop.indexed === true ? (
                                      <span className="shape-hop-status is-indexed">{say('indexedBadge')}</span>
                                    ) : null}
                                  </div>
                                  {hop.suggestedIndex ? (
                                    <div className="shape-check-btn-group">
                                      <button
                                        type="button"
                                        className="shape-check-inline-btn"
                                        title={hop.suggestedIndex}
                                        onClick={() => void copySql(hopKey, hop.suggestedIndex!)}
                                      >
                                        {copiedKey === hopKey ? say('copiedIndexSql') : say('copyIndexSql')}
                                      </button>
                                      <button
                                        type="button"
                                        className="shape-check-inline-btn"
                                        onClick={() => openSqlInEditor(hop.suggestedIndex!)}
                                      >
                                        {say('openInSql')}
                                      </button>
                                    </div>
                                  ) : null}
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </>
              )}
            </>
          )
        ) : (
          <>
            <div className="shape-check-drift-bar">
              <span className="shape-check-drift-label">{say('compareAgainst')}</span>
              {siblingsFirst.map((c) => {
                const activeChoice = c.id === compareTarget?.id;
                return (
                  <button
                    key={c.id}
                    type="button"
                    className={`env-pill tone-${c.tier}${activeChoice ? ' active' : ''}`}
                    aria-pressed={activeChoice}
                    onClick={() => setSelectedCompare(c.id)}
                  >
                    <span className="env-pill-dot" aria-hidden="true" />
                    <span>{c.env ? `${c.database}@${c.env}` : c.name}</span>
                  </button>
                );
              })}
            </div>
            {drift.isPending ? (
              <p className="loading">{say('comparingEnvironments')}</p>
            ) : drift.isError ? (
              <p className="note">{(drift.error as Error).message}</p>
            ) : diffResult.same || !diffTables.length ? (
              <p className="find-note">{say('driftIdentical', { other: compareLabel })}</p>
            ) : (
              <>
                <p className="find-note">{say('driftSummary', { count: diffTables.length, other: compareLabel })}</p>
                {diffTables.map((td) => {
                  const meta = findTable(td.table) as TableMeta | undefined;
                  const qualified = qualifiedTableName(meta, td.table);
                  const targetDialect = (
                    (compareTarget as { dialect?: string } | undefined)?.dialect ??
                    (state as { schema?: { dialect?: string } }).schema?.dialect ??
                    ''
                  ).toLowerCase();
                  const isSqlite = targetDialect === 'sqlite';
                  const ddlLines: string[] = [];
                  if (!td.onlyIn && meta) {
                    for (const colName of td.columnsOnlyLeft ?? []) {
                      const col = meta.columns?.find((c) => c.name === colName);
                      if (col) {
                        ddlLines.push(
                          `ALTER TABLE ${qualified} ADD COLUMN ${quoteIdent(col.name)} ${col.type || 'TEXT'}${!col.nullable ? ' NOT NULL' : ''}${col.default ? ` DEFAULT ${col.default}` : ''};`,
                        );
                      }
                    }
                    for (const ch of td.changed ?? []) {
                      if (ch.what === 'nullable') {
                        if (isSqlite) {
                          ddlLines.push(
                            say('sqliteRebuildNullability', {
                              table: qualified,
                              column: quoteIdent(ch.column),
                              nullability: ch.left === 'false' ? 'NOT NULL' : 'NULL',
                            }),
                          );
                        } else {
                          ddlLines.push(
                            `ALTER TABLE ${qualified} ALTER COLUMN ${quoteIdent(ch.column)} ${ch.left === 'false' ? 'SET NOT NULL' : 'DROP NOT NULL'};`,
                          );
                        }
                      } else if (ch.what === 'type') {
                        if (isSqlite) {
                          ddlLines.push(
                            say('sqliteRebuildType', {
                              table: qualified,
                              column: quoteIdent(ch.column),
                              type: ch.left,
                            }),
                          );
                        } else {
                          ddlLines.push(`ALTER TABLE ${qualified} ALTER COLUMN ${quoteIdent(ch.column)} TYPE ${ch.left};`);
                        }
                      }
                    }
                  }
                  const driftSql = ddlLines.length > 0 ? ddlLines.join('\n') : null;
                  const driftKey = `drift:${td.table}`;
                  return (
                    <div key={td.table} className="shape-check-group">
                      <button
                        type="button"
                        className="shape-check-table"
                        disabled={td.onlyIn === 'right'}
                        title={say('openTable', { table: td.table })}
                        onClick={() => {
                          if (td.onlyIn === 'right') return;
                          close();
                          go(tableView(meta?.id ?? td.table), 'reset');
                        }}
                      >
                        <span>{meta?.name ?? td.table}</span>
                      </button>
                      <div className="shape-check-rule-group tone-medium">
                        {td.onlyIn === 'left' ? <p className="shape-check-diff-line">{say('onlyHere')}</p> : null}
                        {td.onlyIn === 'right' ? (
                          <p className="shape-check-diff-line">{say('onlyInOther', { other: compareLabel })}</p>
                        ) : null}
                        {td.columnsOnlyLeft?.length ? (
                          <p className="shape-check-diff-line">{say('colsOnlyHere', { columns: td.columnsOnlyLeft.join(', ') })}</p>
                        ) : null}
                        {td.columnsOnlyRight?.length ? (
                          <p className="shape-check-diff-line">{say('colsOnlyOther', { columns: td.columnsOnlyRight.join(', ') })}</p>
                        ) : null}
                        {td.changed?.map((ch, idx) => (
                          <p key={idx} className="shape-check-diff-line">
                            {say('colChanged', { column: ch.column, what: ch.what, left: ch.left, right: ch.right })}
                          </p>
                        ))}
                        {td.keysOnlyLeft?.length ? (
                          <p className="shape-check-diff-line">{say('keysOnlyHere', { keys: td.keysOnlyLeft.join('; ') })}</p>
                        ) : null}
                        {td.keysOnlyRight?.length ? (
                          <p className="shape-check-diff-line">{say('keysOnlyOther', { keys: td.keysOnlyRight.join('; ') })}</p>
                        ) : null}
                        {td.deleteRuleChanged?.map((dr, idx) => (
                          <p key={idx} className="shape-check-diff-line">
                            {say('deleteRuleDiff', { key: dr.key, left: dr.left, right: dr.right })}
                          </p>
                        ))}
                        {driftSql ? (
                          <div className="shape-check-fix">
                            <pre>{driftSql}</pre>
                            <div className="shape-check-btn-group">
                              <button type="button" className="shape-check-inline-btn" onClick={() => void copySql(driftKey, driftSql)}>
                                {copiedKey === driftKey ? say('copiedMigrationSql') : say('copyMigrationSql')}
                              </button>
                              <button type="button" className="shape-check-inline-btn" onClick={() => openSqlInEditor(driftSql)}>
                                {say('verifyInSql')}
                              </button>
                            </div>
                          </div>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
