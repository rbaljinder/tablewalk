/**
 * `PolicyRegistry`: `Registry` subclass enforcing table/field blocklists,
 * row redaction, focus neighborhoods, environment-tier policies, row caps,
 * statement timeouts, dynamic credentials, and connection leases.
 */
import { Registry, Refusal, type Adapter, type DatabaseSchema } from '@mistriwork/engine/host';
import { lendWriteView, writeViewOf } from '@mistriwork/engine/adapters/storeHost.js';
import { applyBlocklist, hasBlocklistRules, mergeBlocklists, type BlocklistRules } from '../blocklist.js';
import { computeFocusBlocklist, type FocusSpec } from '../focus.js';
import { applyRedaction } from '../mask.js';
import { getConnectionEnvMeta, setRuntimePolicyResolver, type RuntimeConnectionPolicy } from '../mcp/toolkit.js';
import { applyDeclaredRelations, relationsForConnection, type DeclaredRelationSpec } from '../../shared/relations.js';
import {
  executeCredentialCommand,
  mergeLeaseSpecs,
  mergeRedactColumns,
  minDefined,
  resolveEnvPolicyFromMap,
  type EnvironmentPolicySpec,
  type LeaseSpec,
} from './policyParse.js';

const idempotentAdapters = new WeakSet<Adapter>();

export interface PolicyRegistryOptions {
  environment?: NodeJS.ProcessEnv;
  defaultBlocklist?: BlocklistRules;
  blocklists?: Map<string, BlocklistRules>;
  connectionLeases?: Map<string, LeaseSpec>;
  sessionLease?: LeaseSpec;
  environmentPolicies?: Map<string, EnvironmentPolicySpec>;
  defaultRedact?: boolean;
  forceRedact?: boolean;
  defaultRedactColumns?: string[];
  connectionRedacts?: Map<string, { enabled: boolean; columns?: string[] }>;
  defaultMaxRows?: number;
  connectionMaxRows?: Map<string, number>;
  defaultTimeoutMs?: number;
  connectionTimeouts?: Map<string, number>;
  defaultFocus?: FocusSpec;
  cliFocus?: FocusSpec;
  connectionFocus?: Map<string, FocusSpec>;
  defaultRelations?: DeclaredRelationSpec[];
  connectionRelations?: Map<string, DeclaredRelationSpec[]>;
  defaultCredentialCommand?: string;
  connectionCredentialCommands?: Map<string, string>;
  mcpMode?: boolean;
}

interface ManagedSlot {
  rawAdapter: Adapter;
  wrapped: Adapter;
  schema: DatabaseSchema;
  policySignature: string;
  evicted: boolean;
}

/**
 * First-class `Registry` subclass enforcing table/field blocklists, always-on
 * row redaction, environment-tier policies, session row caps, and connection
 * leases across every route to an adapter (`open`, `refresh`, `dialedAdapter`,
 * `onAdapterDialed`, `lease`, `update`, `remove`, `closeAll`, `list`,
 * `poolStats`, and `add`).
 *
 * Key invariants:
 * - Default top-level policies, `environments.<env>` policies, and CLI/env-var
 *   policies apply dynamically to connections added after construction (CLI
 *   positional/`--db` targets, `--demo`, and browser session connections).
 * - Idle eviction closes the underlying adapter handle in place (`slot.evicted = true`)
 *   without calling `remove`/`add`, so `active` never moves even momentarily.
 * - `applyBlocklist`, `applyRedaction`, and `wrapLeasedAdapter` all build explicit
 *   allowlist `Adapter` facades with zero prototype or unlisted-method inheritance.
 */
export class PolicyRegistry extends Registry {
  private readonly baseEnvironment?: NodeJS.ProcessEnv;
  private readonly dynamicCredentials = new Map<string, Record<string, string>>();
  private readonly defaultBlocklist?: BlocklistRules;
  private readonly blocklists = new Map<string, BlocklistRules>();
  private readonly connectionLeases = new Map<string, LeaseSpec>();
  private readonly sessionLease?: LeaseSpec;
  private readonly environmentPolicies = new Map<string, EnvironmentPolicySpec>();
  private readonly defaultRedact?: boolean;
  private readonly forceRedact: boolean;
  private readonly defaultRedactColumns?: string[];
  private readonly connectionRedacts = new Map<string, { enabled: boolean; columns?: string[] }>();
  private readonly defaultMaxRows?: number;
  private readonly connectionMaxRows = new Map<string, number>();
  private readonly defaultTimeoutMs?: number;
  private readonly connectionTimeouts = new Map<string, number>();
  private readonly defaultFocus?: FocusSpec;
  private readonly cliFocus?: FocusSpec;
  private readonly connectionFocus = new Map<string, FocusSpec>();
  private readonly defaultRelations: DeclaredRelationSpec[] = [];
  private readonly connectionRelations = new Map<string, DeclaredRelationSpec[]>();
  private readonly defaultCredentialCommand?: string;
  private readonly connectionCredentialCommands = new Map<string, string>();
  private readonly credentialRefreshing = new Map<string, Promise<void>>();
  private credentialEnvLock: Promise<void> = Promise.resolve();
  private readonly mcpMode: boolean;

  private readonly slots = new Map<string, ManagedSlot>();
  private readonly inFlight = new Map<string, number>();
  private readonly leasePins = new Map<string, number>();
  private readonly idleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly connMaxTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly expiredIds = new Set<string>();
  private readonly pendingMaxEviction = new Set<string>();
  private readonly evicting = new Map<string, Promise<void>>();
  private readonly reopening = new Map<string, Promise<{ adapter: Adapter; schema: DatabaseSchema }>>();
  private readonly refreshingFromEvict = new Set<string>();
  private sessionExpired = false;
  private sessionMaxTimer?: ReturnType<typeof setTimeout>;

  constructor(options: PolicyRegistryOptions = {}) {
    super(options.environment ? { environment: options.environment } : {});
    this.baseEnvironment = options.environment;
    this.defaultBlocklist = options.defaultBlocklist;
    if (options.blocklists) {
      for (const [id, rules] of options.blocklists) this.blocklists.set(id, rules);
    }
    if (options.connectionLeases) {
      for (const [id, lease] of options.connectionLeases) this.connectionLeases.set(id, lease);
    }
    if (options.environmentPolicies) {
      for (const [envKey, pol] of options.environmentPolicies) this.environmentPolicies.set(envKey, pol);
    }
    this.defaultRedact = options.defaultRedact;
    this.forceRedact = options.forceRedact === true;
    this.defaultRedactColumns = options.defaultRedactColumns;
    if (options.connectionRedacts) {
      for (const [id, spec] of options.connectionRedacts) this.connectionRedacts.set(id, spec);
    }
    this.defaultMaxRows = options.defaultMaxRows;
    if (options.connectionMaxRows) {
      for (const [id, max] of options.connectionMaxRows) this.connectionMaxRows.set(id, max);
    }
    this.defaultTimeoutMs = options.defaultTimeoutMs;
    if (options.connectionTimeouts) {
      for (const [id, ms] of options.connectionTimeouts) this.connectionTimeouts.set(id, ms);
    }
    this.defaultFocus = options.defaultFocus;
    this.cliFocus = options.cliFocus;
    if (options.connectionFocus) {
      for (const [id, spec] of options.connectionFocus) this.connectionFocus.set(id, spec);
    }
    if (options.defaultRelations?.length) {
      this.defaultRelations.push(...options.defaultRelations);
    }
    if (options.connectionRelations) {
      for (const [id, rels] of options.connectionRelations) {
        if (rels.length) this.connectionRelations.set(id, [...rels]);
      }
    }
    this.defaultCredentialCommand = options.defaultCredentialCommand;
    if (options.connectionCredentialCommands) {
      for (const [id, cmd] of options.connectionCredentialCommands) this.connectionCredentialCommands.set(id, cmd);
    }
    this.sessionLease = options.sessionLease;
    this.mcpMode = options.mcpMode === true;

    setRuntimePolicyResolver(this, (id) => this.runtimePolicyFor(id));

    if (this.sessionLease?.maxSeconds) {
      const maxSec = this.sessionLease.maxSeconds;
      this.sessionMaxTimer = setTimeout(
        () => {
          this.sessionExpired = true;
          void (async () => {
            this.clearAllTimers();
            this.slots.clear();
            await super.closeAll().catch(() => {});
            await this.closeServices().catch(() => {});
            if (this.mcpMode && this.sessionLease?.exitOnExpire !== false) {
              console.error(`tablewalk: connection lease (${maxSec}s) expired; closed all connections.`);
              process.stdout.write('', () => process.exit(0));
            }
          })();
        },
        Math.max(25, Math.round(maxSec * 1000)),
      );
      this.sessionMaxTimer.unref();
    }
  }

  setConnectionBlocklist(id: string, rules: BlocklistRules | undefined): void {
    if (!rules || !hasBlocklistRules(rules)) {
      this.blocklists.delete(id);
      return;
    }
    this.blocklists.set(id, rules);
  }

  setConnectionLease(id: string, lease: LeaseSpec | undefined): void {
    if (!lease) {
      this.connectionLeases.delete(id);
      return;
    }
    this.connectionLeases.set(id, lease);
    this.syncPoolIdle(id);
  }

  setConnectionRedact(id: string, spec: { enabled: boolean; columns?: string[] } | undefined): void {
    if (!spec) {
      this.connectionRedacts.delete(id);
      return;
    }
    this.connectionRedacts.set(id, spec);
  }

  setConnectionMaxRows(id: string, maxRows: number | undefined): void {
    if (maxRows === undefined) {
      this.connectionMaxRows.delete(id);
      return;
    }
    this.connectionMaxRows.set(id, maxRows);
  }

  setConnectionTimeoutMs(id: string, timeoutMs: number | undefined): void {
    if (timeoutMs === undefined) {
      this.connectionTimeouts.delete(id);
      return;
    }
    this.connectionTimeouts.set(id, timeoutMs);
  }

  setConnectionFocus(id: string, focus: FocusSpec | undefined): void {
    if (!focus) {
      this.connectionFocus.delete(id);
      return;
    }
    this.connectionFocus.set(id, focus);
  }

  setConnectionCredentialCommand(id: string, cmd: string | undefined): void {
    if (!cmd) {
      this.connectionCredentialCommands.delete(id);
      return;
    }
    this.connectionCredentialCommands.set(id, cmd);
  }

  private syncPoolIdle(id: string): void {
    const cfg = this.configOf(id);
    const effIdle = this.leaseFor(id)?.idleSeconds ?? this.leaseFor(id)?.maxSeconds;
    if (cfg && !cfg.http && effIdle !== undefined && /^postgres(ql)?:\/\//i.test(cfg.url)) {
      cfg.pool = {
        ...(cfg.pool ?? {}),
        minIdle: 0,
        idleSeconds: Math.max(1, Math.ceil(Math.min(cfg.pool?.idleSeconds ?? effIdle, effIdle))),
      };
    }
  }

  private envPolicyFor(id: string): EnvironmentPolicySpec | undefined {
    if (!this.environmentPolicies.size) return undefined;
    const cfg = this.configOf(id);
    if (!cfg) return undefined;
    const meta = getConnectionEnvMeta(this, id);
    return resolveEnvPolicyFromMap(this.environmentPolicies, {
      id,
      name: cfg.name,
      url: cfg.url,
      database: meta?.database,
      env: meta?.env,
    });
  }

  private rulesFor(id: string): BlocklistRules | undefined {
    const withEnv = mergeBlocklists(this.defaultBlocklist, this.envPolicyFor(id)?.blocklist);
    return mergeBlocklists(withEnv, this.blocklists.get(id));
  }

  private focusFor(id: string): FocusSpec | undefined {
    return this.cliFocus ?? this.connectionFocus.get(id) ?? this.envPolicyFor(id)?.focus ?? this.defaultFocus;
  }

  private ownLeaseFor(id: string): LeaseSpec | undefined {
    return mergeLeaseSpecs(this.envPolicyFor(id)?.lease, this.connectionLeases.get(id));
  }

  private leaseFor(id: string): LeaseSpec | undefined {
    return mergeLeaseSpecs(this.sessionLease, this.ownLeaseFor(id));
  }

  private redactFor(id: string): { columns?: string[] } | undefined {
    const envPol = this.envPolicyFor(id);
    const own = this.connectionRedacts.get(id);
    const enabled = this.forceRedact || (own !== undefined ? own.enabled : (envPol?.redact ?? this.defaultRedact ?? false));
    if (!enabled) return undefined;
    const columns = mergeRedactColumns(this.defaultRedactColumns, envPol?.redactColumns, own?.columns);
    return columns ? { columns } : {};
  }

  private maxRowsFor(id: string): number | undefined {
    return minDefined(this.defaultMaxRows, this.envPolicyFor(id)?.maxRows, this.connectionMaxRows.get(id));
  }

  private timeoutMsFor(id: string): number | undefined {
    return minDefined(this.defaultTimeoutMs, this.envPolicyFor(id)?.timeoutMs, this.connectionTimeouts.get(id));
  }

  private credentialCommandFor(id: string): string | undefined {
    const cfg = this.configOf(id);
    /* Never run credential commands for browser session-added connections. */
    if (cfg?.source === 'session') return undefined;
    return this.connectionCredentialCommands.get(id) ?? this.defaultCredentialCommand;
  }

  private async withConnectionEnvironment<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const own = this.dynamicCredentials.get(id);
    if (!own) return fn();
    const prev = this.credentialEnvLock;
    let release!: () => void;
    this.credentialEnvLock = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev.catch(() => {});
    const target = this as unknown as { environment?: NodeJS.ProcessEnv };
    const before = target.environment;
    target.environment = Object.freeze({
      ...process.env,
      ...(this.baseEnvironment ?? {}),
      ...own,
    });
    try {
      return await fn();
    } finally {
      target.environment = before;
      release();
    }
  }

  private async refreshCredentialsFor(id: string): Promise<void> {
    const cmd = this.credentialCommandFor(id);
    if (!cmd) return;
    const inflight = this.credentialRefreshing.get(id);
    if (inflight) {
      await inflight;
      return;
    }
    const cfg = this.configOf(id);
    const connName = cfg?.name ?? id;
    const task = (async () => {
      const fresh = await executeCredentialCommand(cmd, id, connName, this.baseEnvironment);
      this.dynamicCredentials.set(id, fresh);
    })().finally(() => {
      this.credentialRefreshing.delete(id);
    });
    this.credentialRefreshing.set(id, task);
    await task;
  }

  private runtimePolicyFor(id: string): RuntimeConnectionPolicy | undefined {
    const redact = this.redactFor(id);
    const maxRows = this.maxRowsFor(id);
    const timeoutMs = this.timeoutMsFor(id);
    const focus = this.focusFor(id);
    if (!redact && maxRows === undefined && timeoutMs === undefined && !focus) return undefined;
    return {
      ...(redact ? { redactsRows: true, ...(redact.columns ? { redactColumns: redact.columns } : {}) } : {}),
      ...(maxRows !== undefined ? { maxRows } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(focus ? { focused: true } : {}),
    };
  }

  private isExpired(id: string): boolean {
    return this.sessionExpired || this.expiredIds.has(id);
  }

  private assertNotExpired(id: string): void {
    if (this.sessionExpired) {
      throw new Refusal(`Connection lease expired after ${this.sessionLease?.maxSeconds}s; start a new session to reconnect.`);
    }
    if (this.expiredIds.has(id)) {
      const own = this.ownLeaseFor(id);
      throw new Refusal(`Connection "${id}" lease expired after ${own?.maxSeconds}s.`);
    }
  }

  private clearIdleTimer(id: string): void {
    const t = this.idleTimers.get(id);
    if (t) {
      clearTimeout(t);
      this.idleTimers.delete(id);
    }
  }

  private clearAllTimers(): void {
    for (const id of [...this.idleTimers.keys()]) this.clearIdleTimer(id);
    for (const [id, t] of this.connMaxTimers) {
      clearTimeout(t);
      this.connMaxTimers.delete(id);
    }
    if (this.sessionMaxTimer) {
      clearTimeout(this.sessionMaxTimer);
      this.sessionMaxTimer = undefined;
    }
  }

  private isBusy(id: string): boolean {
    return (this.inFlight.get(id) ?? 0) > 0 || (this.leasePins.get(id) ?? 0) > 0;
  }

  /**
   * Close an idle connection's adapter in place without `remove`/`add`, so
   * `active`, `configs()`, and connection metadata remain completely untouched.
   */
  private evictConnection(id: string): Promise<void> {
    const running = this.evicting.get(id);
    if (running) return running;
    if (this.isBusy(id)) return Promise.resolve();
    const slot = this.slots.get(id);
    if (!slot || slot.evicted) return Promise.resolve();
    this.clearIdleTimer(id);
    slot.evicted = true;
    const p = slot.rawAdapter
      .close()
      .catch(() => {})
      .finally(() => {
        this.evicting.delete(id);
      });
    this.evicting.set(id, p);
    return p;
  }

  private scheduleIdle(id: string): void {
    const l = this.leaseFor(id);
    if (!l?.idleSeconds) return;
    this.clearIdleTimer(id);
    if (this.isBusy(id)) return;
    const slot = this.slots.get(id);
    if (!slot || slot.evicted) return;
    const timer = setTimeout(
      () => {
        this.idleTimers.delete(id);
        if (!this.isBusy(id)) {
          void this.evictConnection(id);
        }
      },
      Math.max(25, Math.round(l.idleSeconds * 1000)),
    );
    timer.unref();
    this.idleTimers.set(id, timer);
  }

  private ensureMaxTimer(id: string): void {
    const own = this.ownLeaseFor(id);
    if (!own?.maxSeconds || this.connMaxTimers.has(id)) return;
    const timer = setTimeout(
      () => {
        this.connMaxTimers.delete(id);
        this.expiredIds.add(id);
        if (this.isBusy(id)) {
          this.pendingMaxEviction.add(id);
        } else {
          void this.evictConnection(id);
        }
      },
      Math.max(25, Math.round(own.maxSeconds * 1000)),
    );
    timer.unref();
    this.connMaxTimers.set(id, timer);
  }

  private flushPendingEviction(id: string): void {
    if (this.pendingMaxEviction.has(id) && !this.isBusy(id)) {
      this.pendingMaxEviction.delete(id);
      void this.evictConnection(id);
      return;
    }
    this.scheduleIdle(id);
  }

  private trackFlight<Args extends unknown[], R>(id: string, fn: (...args: Args) => Promise<R>): (...args: Args) => Promise<R> {
    return async (...args: Args): Promise<R> => {
      this.assertNotExpired(id);
      this.clearIdleTimer(id);
      this.inFlight.set(id, (this.inFlight.get(id) ?? 0) + 1);
      try {
        return await fn(...args);
      } finally {
        const next = Math.max(0, (this.inFlight.get(id) ?? 1) - 1);
        if (next === 0) this.inFlight.delete(id);
        else this.inFlight.set(id, next);
        this.flushPendingEviction(id);
      }
    };
  }

  private wrapLeasedAdapter(id: string, base: Adapter): Adapter {
    if (!this.leaseFor(id)) return base;
    const wrapped: Adapter = {
      dialect: base.dialect,
      close: base.close.bind(base),
      introspect: this.trackFlight(id, base.introspect.bind(base)),
      query: this.trackFlight(id, base.query.bind(base)),
      count: this.trackFlight(id, base.count.bind(base)),
    };
    if (base.poolStats) wrapped.poolStats = base.poolStats.bind(base);
    if (base.privileges) wrapped.privileges = this.trackFlight(id, base.privileges.bind(base));
    if (base.triggers) wrapped.triggers = this.trackFlight(id, base.triggers.bind(base));
    if (base.triggerKeys) wrapped.triggerKeys = this.trackFlight(id, base.triggerKeys.bind(base));
    if (base.estimateCount) wrapped.estimateCount = this.trackFlight(id, base.estimateCount.bind(base));
    if (base.countEach) wrapped.countEach = this.trackFlight(id, base.countEach.bind(base));
    if (base.runView) wrapped.runView = this.trackFlight(id, base.runView.bind(base));
    if (base.countView) wrapped.countView = this.trackFlight(id, base.countView.bind(base));
    if (base.runBreakdown) wrapped.runBreakdown = this.trackFlight(id, base.runBreakdown.bind(base));
    if (base.countBreakdown) wrapped.countBreakdown = this.trackFlight(id, base.countBreakdown.bind(base));
    if (base.aggregate) wrapped.aggregate = this.trackFlight(id, base.aggregate.bind(base));
    if (base.scopeReads) wrapped.scopeReads = this.trackFlight(id, base.scopeReads.bind(base));
    if (base.runSql) wrapped.runSql = this.trackFlight(id, base.runSql.bind(base));
    if (base.explainSql) wrapped.explainSql = this.trackFlight(id, base.explainSql.bind(base));
    if (base.profile) wrapped.profile = this.trackFlight(id, base.profile.bind(base));
    if (base.ddl) wrapped.ddl = this.trackFlight(id, base.ddl.bind(base));
    if (base.insert) wrapped.insert = this.trackFlight(id, base.insert.bind(base));
    if (base.update) wrapped.update = this.trackFlight(id, base.update.bind(base));
    if (base.remove) wrapped.remove = this.trackFlight(id, base.remove.bind(base));
    if (base.transaction) {
      const txFn = base.transaction.bind(base);
      wrapped.transaction = <T>(run: Parameters<NonNullable<Adapter['transaction']>>[0]): Promise<T> =>
        this.trackFlight(id, () => txFn(run) as Promise<T>)();
    }
    if (base.scopeTransaction) {
      const scopeTxFn = base.scopeTransaction.bind(base);
      wrapped.scopeTransaction = <T>(
        scope: Parameters<NonNullable<Adapter['scopeTransaction']>>[0],
        run: Parameters<NonNullable<Adapter['scopeTransaction']>>[1],
      ): Promise<T> => this.trackFlight(id, () => scopeTxFn(scope, run) as Promise<T>)();
    }
    const innerView = writeViewOf(base);
    lendWriteView(wrapped, {
      over: innerView ? innerView.over : base,
      records: (records) => (innerView ? innerView.records(records) : records),
      catalog: (catalog) => (innerView ? innerView.catalog(catalog) : catalog),
    });
    return wrapped;
  }

  setConnectionRelations(id: string, relations: DeclaredRelationSpec[] | undefined): void {
    if (!relations?.length) {
      this.connectionRelations.delete(id);
      return;
    }
    this.connectionRelations.set(id, [...relations]);
  }

  private relationsFor(id: string): DeclaredRelationSpec[] {
    const name = this.configOf(id)?.name;
    const top = relationsForConnection(this.defaultRelations, id, name);
    const own = this.connectionRelations.get(id) ?? [];
    return top.length || own.length ? [...top, ...own] : [];
  }

  private decorateOpened(id: string, rawAdapter: Adapter, rawSchema: DatabaseSchema): { adapter: Adapter; schema: DatabaseSchema } {
    const relations = this.relationsFor(id);
    const rules = this.rulesFor(id);
    const focusSpec = this.focusFor(id);
    const redactSpec = this.redactFor(id);
    const leaseSpec = this.leaseFor(id);
    const policySignature = JSON.stringify({
      relations: relations.length ? relations : null,
      rules: rules ?? null,
      focus: focusSpec ?? null,
      redact: redactSpec ?? null,
      lease: leaseSpec ?? null,
    });

    const hit = this.slots.get(id);
    if (hit && !hit.evicted && hit.rawAdapter === rawAdapter && hit.policySignature === policySignature) {
      this.scheduleIdle(id);
      return { adapter: hit.wrapped, schema: hit.schema };
    }

    /* Make `rawAdapter.close()` idempotent once per underlying adapter so in-place
       idle eviction followed later by `super.refresh(id)` or `super.closeAll()`
       never double-closes a `node:sqlite` handle. */
    if (!idempotentAdapters.has(rawAdapter)) {
      idempotentAdapters.add(rawAdapter);
      let rawClosed = false;
      const origClose = rawAdapter.close.bind(rawAdapter);
      rawAdapter.close = async () => {
        if (rawClosed) return;
        rawClosed = true;
        await origClose();
      };
    }

    const cfg = this.configOf(id);
    const label = cfg?.name ?? id;
    /* Inject virtual relations BEFORE focus and blocklist so `--focus` discovers
       neighbors over virtual edges and `applyBlocklist` prunes any virtual edge
       that touches a blocked table or column. */
    const withRelations = relations.length ? applyDeclaredRelations(rawSchema, relations) : rawSchema;
    const focusRules = focusSpec ? computeFocusBlocklist(withRelations, focusSpec).rules : undefined;
    const effectiveRules = mergeBlocklists(rules, focusRules);
    const shouldFenceCatalog = Boolean((effectiveRules && hasBlocklistRules(effectiveRules)) || focusSpec);
    const blocked = shouldFenceCatalog
      ? applyBlocklist(rawAdapter, withRelations, label, effectiveRules ?? { tables: [], fields: {} }, { fenceSql: Boolean(focusSpec) })
      : { adapter: rawAdapter, schema: withRelations };
    const redacted = redactSpec ? applyRedaction(blocked.adapter, blocked.schema, label, redactSpec) : blocked;
    const leased = this.wrapLeasedAdapter(id, redacted.adapter);
    this.slots.set(id, { rawAdapter, wrapped: leased, schema: redacted.schema, policySignature, evicted: false });
    this.ensureMaxTimer(id);
    this.scheduleIdle(id);
    return { adapter: leased, schema: redacted.schema };
  }

  override add(config: Parameters<Registry['add']>[0], options?: Parameters<Registry['add']>[1]): ReturnType<Registry['add']> {
    const added = super.add(config, options);
    if (added.source !== 'config') {
      const envPol = this.envPolicyFor(added.id);
      if (envPol?.rows === false && !added.writable) {
        added.rows = false;
      }
    }
    this.syncPoolIdle(added.id);
    return added;
  }

  override onAdapterDialed(hook: (id: string, adapter: Adapter) => void): void {
    super.onAdapterDialed((id, rawAdapter) => {
      /* Never expose an unwrapped adapter beneath a blocklist, focus, or redaction policy to dial listeners. */
      if (this.rulesFor(id) || this.focusFor(id) || this.redactFor(id)) return;
      hook(id, rawAdapter);
    });
  }

  override dialedAdapter(id: string): Adapter | undefined {
    if (this.rulesFor(id) || this.focusFor(id) || this.redactFor(id) || this.slots.get(id)?.evicted || this.isExpired(id)) {
      return undefined;
    }
    return super.dialedAdapter(id);
  }

  override lease(id: string): () => void {
    this.assertNotExpired(id);
    this.clearIdleTimer(id);
    this.leasePins.set(id, (this.leasePins.get(id) ?? 0) + 1);
    const releaseSuper = super.lease(id);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = Math.max(0, (this.leasePins.get(id) ?? 1) - 1);
      if (next === 0) this.leasePins.delete(id);
      else this.leasePins.set(id, next);
      releaseSuper();
      this.flushPendingEviction(id);
    };
  }

  override async open(id: string): Promise<{ adapter: Adapter; schema: DatabaseSchema }> {
    this.assertNotExpired(id);
    const pendingEvict = this.evicting.get(id);
    if (pendingEvict) await pendingEvict;

    if (!this.refreshingFromEvict.has(id)) {
      const existingReopen = this.reopening.get(id);
      if (existingReopen) return existingReopen;
      const currentSlot = this.slots.get(id);
      if (currentSlot?.evicted) {
        const reopenPromise = (async () => {
          this.slots.delete(id);
          this.refreshingFromEvict.add(id);
          try {
            await this.refreshCredentialsFor(id);
            return await super.refresh(id);
          } finally {
            this.refreshingFromEvict.delete(id);
          }
        })().finally(() => {
          this.reopening.delete(id);
        });
        this.reopening.set(id, reopenPromise);
        return reopenPromise;
      }
      if (!currentSlot) {
        await this.refreshCredentialsFor(id);
      }
    }

    const opened = await this.withConnectionEnvironment(id, () => super.open(id));
    return this.decorateOpened(id, opened.adapter, opened.schema);
  }

  override async refresh(id: string): Promise<{ adapter: Adapter; schema: DatabaseSchema }> {
    this.assertNotExpired(id);
    const pendingEvict = this.evicting.get(id);
    if (pendingEvict) await pendingEvict;
    this.slots.delete(id);
    this.refreshingFromEvict.add(id);
    try {
      await this.refreshCredentialsFor(id);
      return await super.refresh(id);
    } finally {
      this.refreshingFromEvict.delete(id);
    }
  }

  override async update(
    id: string,
    patch: Parameters<Registry['update']>[1],
    options?: Parameters<Registry['update']>[2],
  ): ReturnType<Registry['update']> {
    const before = this.configOf(id);
    const updated = await super.update(id, patch, options);
    if (
      before &&
      ((patch.url !== undefined && patch.url !== before.url) ||
        (patch.schemas !== undefined && JSON.stringify(patch.schemas) !== JSON.stringify(before.schemas)))
    ) {
      this.clearIdleTimer(id);
      this.slots.delete(id);
    }
    return updated;
  }

  override async remove(id: string): Promise<void> {
    this.clearIdleTimer(id);
    const mt = this.connMaxTimers.get(id);
    if (mt) {
      clearTimeout(mt);
      this.connMaxTimers.delete(id);
    }
    this.slots.delete(id);
    this.blocklists.delete(id);
    this.connectionLeases.delete(id);
    this.connectionRedacts.delete(id);
    this.connectionMaxRows.delete(id);
    this.connectionTimeouts.delete(id);
    this.connectionFocus.delete(id);
    this.connectionCredentialCommands.delete(id);
    this.dynamicCredentials.delete(id);
    this.pendingMaxEviction.delete(id);
    await super.remove(id);
  }

  override async closeAll(): Promise<void> {
    this.clearAllTimers();
    this.slots.clear();
    this.pendingMaxEviction.clear();
    this.dynamicCredentials.clear();
    await super.closeAll();
  }

  override list(): ReturnType<Registry['list']> {
    return super.list().map((item) => {
      const rules = this.rulesFor(item.id);
      const focusSpec = this.focusFor(item.id);
      const redactSpec = this.redactFor(item.id);
      const maxRows = this.maxRowsFor(item.id);
      const timeoutMs = this.timeoutMsFor(item.id);
      const slot = this.slots.get(item.id);
      const evictedOrExpired = Boolean(slot?.evicted) || this.isExpired(item.id);
      return {
        ...item,
        ...(evictedOrExpired
          ? { connected: false, tables: undefined }
          : slot
            ? { connected: true, tables: slot.schema.tables.length }
            : {}),
        ...(rules || redactSpec || focusSpec ? { hidesColumns: true } : {}),
        ...(redactSpec ? { redactsRows: true } : {}),
        ...(focusSpec ? { focused: true } : {}),
        ...(maxRows !== undefined ? { maxRows } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      } as ReturnType<Registry['list']>[number];
    });
  }

  override poolStats(): ReturnType<Registry['poolStats']> {
    if (this.sessionExpired) return [];
    const activePositions = new Set<number>();
    this.configs().forEach((cfg, idx) => {
      const slot = this.slots.get(cfg.id);
      if (slot && !slot.evicted && !this.expiredIds.has(cfg.id)) {
        activePositions.add(idx + 1);
      }
    });
    return super.poolStats().filter((stat) => activePositions.has(stat.position));
  }
}
