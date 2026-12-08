// One sidecar per workspace: opens the vault and the cache, builds the enabled connectors, binds
// their targets, and runs them — on the scheduler, from webhooks, or once on demand. Connector code
// runs in this process, never in krnl-serve, so a crashing or hanging connector cannot take the
// workspace down with it.
//
// Every entry point (scheduled ticks, `sync --once`, `runStream()`, webhook events) goes through one
// lock per (connector, stream), so a stream never runs twice at once. Spooled webhook events have
// their own worker loop, independent of the scheduler and of new traffic.

import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { builtinConnectors, type ConnectorFactory } from '../connectors/index.js';
import { systemClock, type Clock } from './clock.js';
import { RESERVED_CONNECTOR_ID, WORKSPACE_KEY_REF, type SidecarConfig } from './config.js';
import { RETRY_CAP_MS, Runner, type Faults, type LoadedConnector, type RunResult } from './context.js';
import { durationMs } from './duration.js';
import type { Resolver } from './egress.js';
import { ensurePrivateFile, ensureWorkspaceDir, readPrivateFile, writeFileAtomic } from './fs-secure.js';
import type { KeyProvider } from './keys.js';
import { KrnlClient } from './krnl-client.js';
import { createLogger, Redactor, type LogSink, type Logger } from './redact.js';
import { backoffMs, realSleep, type Sleep } from './retry.js';
import { Scheduler, type ScheduledStream } from './scheduler.js';
import { KrnlSinks, resolveInstall, type Bindings } from './sinks.js';
import { EVENT_LEASE_MS, StateStore } from './state.js';
import { Vault } from './vault.js';
import { createAdminServer, createWebhookServer, type WebhookEndpoint } from './webhook-server.js';

export interface SidecarOptions {
  dataDir: string;
  config: SidecarConfig;
  keyProvider: KeyProvider;
  registry?: readonly ConnectorFactory[];
  clock?: Clock;
  logSink?: LogSink;
  /** The transport behind connectors' `ctx.fetch` (still allowlisted and address-checked). */
  egressFetch?: typeof fetch;
  /** DNS behind the egress address check. */
  egressResolve?: Resolver;
  /** The fetch used to reach krnl-serve. */
  krnlFetch?: typeof fetch;
  sleep?: Sleep;
  random?: () => number;
  tickMs?: number;
  wakeJitterMs?: number | [number, number];
  /** How often the webhook worker looks for due events. Default 5s. */
  eventPollMs?: number;
  /** The admin API's bearer token; otherwise read from (or generated into) `admin.token`. */
  adminToken?: string;
  faults?: Faults;
}

export const MAX_EVENT_ATTEMPTS = 10;
/** A webhook nudge never reruns a stream attempted less than this long ago. */
export const NUDGE_MIN_INTERVAL_MS = 60_000;
const EVENT_RETRY_BASE_MS = 30_000;
const EVENT_PAGE = 100;

export class Sidecar {
  readonly redactor: Redactor;
  readonly logger: Logger;
  readonly state: StateStore;
  readonly vault: Vault;
  readonly client: KrnlClient;
  readonly sinks: KrnlSinks;
  readonly runner: Runner;
  readonly scheduler: Scheduler;
  readonly connectors = new Map<string, LoadedConnector>();
  readonly endpoints = new Map<string, WebhookEndpoint>();
  readonly loadErrors = new Map<string, string>();
  private readonly shutdown = new AbortController();
  /** Who holds this sidecar's claims on spooled webhook events. */
  readonly workerId = `${process.pid}:${randomBytes(6).toString('hex')}`;
  private readonly locks = new Map<string, Promise<RunResult>>();
  private bindings: Bindings | null = null;
  private booting: Promise<Bindings> | null = null;
  private eventQueue: Promise<void> = Promise.resolve();
  private eventWorker: Promise<void> | null = null;
  private servers: Server[] = [];
  private closing: Promise<void> | null = null;
  private readonly clock: Clock;
  private readonly opts: SidecarOptions;

  private constructor(opts: SidecarOptions, parts: { redactor: Redactor; logger: Logger; vault: Vault; state: StateStore; workspaceKey: string }) {
    this.opts = opts;
    const cfg = opts.config;
    this.clock = opts.clock ?? systemClock;
    this.redactor = parts.redactor;
    this.logger = parts.logger;
    this.vault = parts.vault;
    this.state = parts.state;
    this.client = new KrnlClient({
      url: cfg.krnlUrl,
      workspaceKey: parts.workspaceKey,
      agent: cfg.agent,
      redactor: this.redactor,
      fetchImpl: opts.krnlFetch,
      sleep: opts.sleep,
      random: opts.random,
    });
    this.sinks = new KrnlSinks(this.client, cfg.targets ?? {}, this.state, {
      owner: cfg.owner,
      project: cfg.project,
      channel: cfg.alertsChannel,
      logger: this.logger,
      // Use a custom clock only when injected (tests); otherwise KrnlSinks uses performance.now().
      now: opts.clock ? () => this.clock.now().getTime() : undefined,
    });
    this.runner = new Runner({
      state: this.state,
      vault: this.vault,
      sinks: this.sinks,
      redactor: this.redactor,
      logger: this.logger,
      clock: this.clock,
      egress: { allowLoopbackHttp: cfg.allowLoopbackHttp, fetchImpl: opts.egressFetch, resolve: opts.egressResolve, sleep: opts.sleep },
      random: opts.random,
      faults: opts.faults,
      signal: this.shutdown.signal,
    });
    this.loadConnectors(opts.registry ?? builtinConnectors);
    this.scheduler = new Scheduler({
      streams: this.scheduledStreams(),
      run: (c, s) => this.runStream(c, s),
      lastRun: (c, s) => this.state.getRun(c, s),
      clock: this.clock,
      tickMs: opts.tickMs,
      wakeJitterMs: opts.wakeJitterMs,
      random: opts.random,
      sleep: opts.sleep,
      signal: this.shutdown.signal,
      reconcile: (now) => void this.state.reconcileClock(now, RETRY_CAP_MS),
      afterRuns: () => this.afterRuns(),
      onError: (e) => this.logger.log('error', 'Scheduler error', { error: this.redactor.message(e) }),
    });
  }

  static async open(opts: SidecarOptions): Promise<Sidecar> {
    const redactor = new Redactor();
    const logger = createLogger(redactor, opts.logSink).child({ workspace: opts.config.workspaceId });
    const vault = await Vault.open({ dataDir: opts.dataDir, workspaceId: opts.config.workspaceId, keyProvider: opts.keyProvider, redactor });
    try {
      const workspaceKey = await vault.get(WORKSPACE_KEY_REF.connector, WORKSPACE_KEY_REF.name);
      if (!workspaceKey) throw new Error('No workspace key in the vault: run `krnl-connectors link`');
      const state = new StateStore({ dataDir: opts.dataDir, workspaceId: opts.config.workspaceId, redactor });
      try {
        return new Sidecar(opts, { redactor, logger, vault, state, workspaceKey });
      } catch (e) {
        state.close();
        throw e;
      }
    } catch (e) {
      vault.close();
      throw e;
    }
  }

  private loadConnectors(registry: readonly ConnectorFactory[]): void {
    for (const [id, entry] of Object.entries(this.opts.config.connectors)) {
      if (entry.enabled === false) continue;
      try {
        if (id === RESERVED_CONNECTOR_ID) throw new Error('Reserved id');
        const factory = registry.find((f) => f.id === id);
        if (!factory) throw new Error(`Unknown connector "${id}"`);
        const connector = factory.create(entry.config);
        if (connector.id !== id) throw new Error(`Connector "${id}" calls itself "${connector.id}"`);
        const config = connector.config(entry.config);
        for (const s of Object.values(connector.streams ?? {})) durationMs(s.every);
        const lc: LoadedConnector = { connector, config };
        this.connectors.set(id, lc);
        for (const [endpointId, handler] of Object.entries(connector.webhooks ?? {})) {
          if (this.endpoints.has(endpointId)) throw new Error(`Webhook endpoint "${endpointId}" is claimed twice`);
          this.endpoints.set(endpointId, { endpointId, connectorId: id, handler, secret: this.runner.secretFor(connector) });
        }
      } catch (e) {
        // One broken connector is reported and skipped; the others still run.
        const message = this.redactor.message(e);
        this.loadErrors.set(id, message);
        this.connectors.delete(id);
        this.logger.log('error', 'Connector not loaded', { connector: id, error: message });
      }
    }
  }

  private scheduledStreams(): ScheduledStream[] {
    const out: ScheduledStream[] = [];
    for (const [id, lc] of this.connectors) {
      for (const [stream, def] of Object.entries(lc.connector.streams ?? {})) {
        out.push({ connector: id, stream, everyMs: durationMs(def.every), onWake: def.onWake });
      }
    }
    return out;
  }

  /**
   * Binds targets to databases (once; concurrent callers share one attempt): configured ids, or
   * the burn tracker's (BURN_TRACKER_TEMPLATE). Only a complete binding (every required target) is kept; anything less fails
   * and is tried again on the next run, with the stream's backoff. Shutdown aborts it.
   */
  boot(): Promise<Bindings> {
    if (this.bindings) return Promise.resolve(this.bindings);
    if (!this.booting) {
      const cfg = this.opts.config;
      this.booting = resolveInstall(this.client, { targets: cfg.targets, template: cfg.template, project: cfg.project }, this.shutdown.signal)
        .then(({ bindings: b, adoptedProperties }) => {
          this.bindings = b;
          this.sinks.setBindings(b, adoptedProperties);
          return b;
        })
        .finally(() => {
          this.booting = null;
        });
    }
    return this.booting;
  }

  /** Runs `fn` unless `key` is already running, in which case the running attempt's result is shared. */
  private withLock(key: string, fn: () => Promise<RunResult>): Promise<RunResult> {
    const running = this.locks.get(key);
    if (running) return running;
    const p = fn().finally(() => {
      if (this.locks.get(key) === p) this.locks.delete(key);
    });
    this.locks.set(key, p);
    return p;
  }

  runStream(connector: string, stream: string): Promise<RunResult> {
    const lc = this.connectors.get(connector);
    if (!lc) return Promise.reject(new Error(`Connector "${connector}" is not loaded`));
    return this.withLock(`${connector}/${stream}`, async () => {
      if (this.shutdown.signal.aborted) throw new Error('The sidecar is shutting down');
      try {
        await this.boot();
      } catch (e) {
        // A binding failure backs off like any other failure of this stream.
        this.logger.log('error', 'Could not bind target databases', { error: this.redactor.message(e) });
        return this.runner.fail(connector, stream, e);
      }
      return this.runner.runStream(lc, stream);
    });
  }

  /** Every stream of every loaded connector, once, regardless of schedule. */
  async syncOnce(): Promise<RunResult[]> {
    const results: RunResult[] = [];
    for (const s of this.scheduledStreams()) results.push(await this.runStream(s.connector, s.stream));
    await this.drainEvents();
    await this.afterRuns();
    return results;
  }

  /**
   * Starts every stream (of one connector, or of all) once, now, without waiting for it: "Sync now".
   * A stream already running is not started twice (`withLock`). Returns how many were started.
   */
  syncInBackground(connector?: string): number {
    if (connector !== undefined && !this.connectors.has(connector)) throw new Error('That connector is not running');
    const streams = this.scheduledStreams().filter((s) => connector === undefined || s.connector === connector);
    void Promise.allSettled(
      streams.map((s) =>
        this.runStream(s.connector, s.stream).catch((e) => {
          this.logger.log('warn', 'Sync now could not run a stream', { connector: s.connector, stream: s.stream, error: this.redactor.message(e) });
        }),
      ),
    ).then(() => this.afterRuns());
    return streams.length;
  }

  // ---- webhook events ----

  /** Processes every due spooled event, a page at a time; resolves when none is due. */
  drainEvents(): Promise<void> {
    this.eventQueue = this.eventQueue
      .then(() => this.processDue())
      .catch((e) => {
        this.logger.log('error', 'Webhook processing failed', { error: this.redactor.message(e) });
      });
    return this.eventQueue;
  }

  private async processDue(): Promise<void> {
    try {
      await this.processPages();
    } finally {
      await this.runDueNudges();
    }
  }

  /**
   * Runs the streams handled webhook events asked for (`WebhookHandler.nudge`). Nudges live in
   * state.db (recorded with the event itself), so one that cannot run yet — the stream ran less than
   * a minute ago, or is backing off — still runs on a later pass, and survives a restart. Each is
   * claimed atomically, so the daemon and `events replay` never both run it, and it is cleared only
   * by a successful run that started after it was requested.
   */
  private async runDueNudges(): Promise<void> {
    for (const n of this.state.pendingNudges()) {
      if (this.shutdown.signal.aborted) return;
      const { connector, stream } = n;
      const lc = this.connectors.get(connector);
      if (!lc) continue; // not loaded here: keep it for a process that has it
      if (!lc.connector.streams?.[stream]) {
        this.state.dropNudge(connector, stream);
        continue;
      }
      const now = this.clock.now();
      const run = this.state.getRun(connector, stream);
      if (run.nextRetryAt && run.nextRetryAt.getTime() > now.getTime()) continue;
      if (run.lastAttemptAt && now.getTime() - run.lastAttemptAt.getTime() < NUDGE_MIN_INTERVAL_MS) continue;
      // A run already in flight started before this nudge may have; never let it stand in for one.
      if (this.locks.has(`${connector}/${stream}`)) continue;
      const claim = this.state.claimNudge(connector, stream, this.workerId, now);
      if (!claim) continue;
      let ok = false;
      try {
        ok = (await this.runStream(connector, stream)).ok;
      } catch (e) {
        this.logger.log('warn', 'A webhook nudge could not run its stream', { connector, stream, error: this.redactor.message(e) });
      }
      if (ok) this.state.finishNudge(connector, stream, this.workerId, claim.generation);
      else this.state.releaseNudge(connector, stream, this.workerId);
    }
  }

  private async processPages(): Promise<void> {
    const now = this.clock.now();
    const maxRunMs = Math.max(1_000, EVENT_LEASE_MS - 60_000);
    // Keyset pagination: rows that cannot run now (unknown endpoint) never hide the ones behind them.
    for (let after = 0; !this.shutdown.signal.aborted; ) {
      const page = this.state.dueEvents(now, after, EVENT_PAGE);
      if (page.length === 0) return;
      for (const ev of page) {
        after = ev.rowid;
        if (this.shutdown.signal.aborted) return;
        const endpoint = this.endpoints.get(ev.endpointId);
        const lc = endpoint && this.connectors.get(endpoint.connectorId);
        if (!lc) continue;
        // Bind before claiming so slow template binding never consumes the delivery's lease.
        let bootError: unknown = null;
        try {
          await this.boot();
        } catch (e) {
          if (this.shutdown.signal.aborted) return;
          bootError = e;
        }
        // An atomic claim: another worker (the daemon, `events replay`) never runs concurrently.
        const claimed = this.state.claimEvent(ev.rowid, this.workerId, this.clock.now());
        if (!claimed) continue;
        let r: RunResult;
        if (bootError !== null) {
          r = { connector: lc.connector.id, stream: `webhook:${ev.endpointId}`, ok: false, error: this.redactor.message(bootError), consecutiveFailures: 0 };
        } else {
          try {
            r = await this.withLock(`${lc.connector.id}/webhook:${ev.endpointId}`, () =>
              this.runner.runWebhookEvent(lc, ev.endpointId, claimed.payload, claimed.receivedAt, Math.min(10 * 60_000, maxRunMs)),
            );
          } catch (e) {
            r = { connector: lc.connector.id, stream: `webhook:${ev.endpointId}`, ok: false, error: this.redactor.message(e), consecutiveFailures: 0 };
          }
        }
        const at = this.clock.now();
        if (r.ok) {
          const nudge = endpoint?.handler.nudge;
          const ask = typeof nudge === 'string' && nudge ? { connector: lc.connector.id, stream: nudge } : undefined;
          if (!this.state.markEventProcessed(ev.rowid, this.workerId, at, ask)) this.logger.log('warn', 'Lost the claim on a webhook event before finishing it', { endpoint: ev.endpointId });
          continue;
        }
        // Orderly shutdown releases the claim without burning a delivery's retry budget.
        if (this.shutdown.signal.aborted) {
          this.state.releaseEventClaim(ev.rowid, this.workerId);
          return;
        }
        const retryAt = new Date(at.getTime() + backoffMs(claimed.attempts, EVENT_RETRY_BASE_MS, RETRY_CAP_MS, this.opts.random));
        const outcome = this.state.recordEventFailure(ev.rowid, this.workerId, r.error ?? 'failed', at, retryAt, MAX_EVENT_ATTEMPTS);
        if (outcome?.failed) this.logger.log('error', 'Webhook event failed for good; replay it with `krnl-connectors events replay`', { endpoint: ev.endpointId });
      }
    }
  }

  /** Puts failed webhook events back in the queue and processes them. Returns how many. */
  async replayFailedEvents(endpointId?: string): Promise<number> {
    const n = this.state.replayFailedEvents(endpointId);
    if (n) await this.drainEvents();
    return n;
  }

  /** The background loop that works the spool, independent of the scheduler and of new traffic. */
  startEventWorker(): void {
    if (this.eventWorker) return;
    const every = this.opts.eventPollMs ?? 5_000;
    const sleep = this.opts.sleep ?? realSleep;
    this.eventWorker = (async () => {
      while (!this.shutdown.signal.aborted) {
        await this.drainEvents();
        try {
          await sleep(every, this.shutdown.signal);
        } catch {
          return;
        }
      }
    })();
  }

  private async afterRuns(): Promise<void> {
    if (this.shutdown.signal.aborted) return;
    const failing = this.state.runs().filter((r) => r.consecutiveFailures > 0 && this.connectors.has(r.connector));
    const events = this.state.eventCounts();
    let doing = failing.length
      ? `Connectors: ${failing.map((r) => `${r.connector}/${r.stream} failing (${r.consecutiveFailures}x)`).join(', ')}`
      : `Connectors: ${this.connectors.size} connector${this.connectors.size === 1 ? '' : 's'} healthy`;
    if (events.failed) doing += `; ${events.failed} webhook event${events.failed === 1 ? '' : 's'} failed`;
    try {
      await this.sinks.checkin(doing, this.shutdown.signal);
    } catch (e) {
      this.logger.log('warn', 'Checkin failed', { error: this.redactor.message(e) });
    }
  }

  /** Health, webhook spool state and secret names — never secret values. */
  status(): Record<string, unknown> {
    const connectors = [...new Set([...this.connectors.keys(), ...this.loadErrors.keys()])].map((id) => {
      const lc = this.connectors.get(id);
      return {
        id,
        loaded: !!lc,
        error: this.loadErrors.get(id) ?? null,
        secrets: (lc?.connector.secrets ?? []).map((name) => ({ name, set: this.vault.has(id, name) })),
        streams: Object.keys(lc?.connector.streams ?? {}).map((s) => {
          const r = this.state.getRun(id, s);
          return {
            stream: s,
            lastSuccessAt: r.lastSuccessAt?.toISOString() ?? null,
            consecutiveFailures: r.consecutiveFailures,
            nextRetryAt: r.nextRetryAt?.toISOString() ?? null,
            lastError: r.lastError,
          };
        }),
        webhooks: Object.keys(lc?.connector.webhooks ?? {}),
      };
    });
    const events = {
      ...this.state.eventCounts(),
      pendingNudges: this.state.pendingNudges().map((n) => ({ connector: n.connector, stream: n.stream, requestedAt: n.requestedAt.toISOString() })),
      failedEvents: this.state.failedEvents(20).map((e) => ({
        endpoint: e.endpointId,
        event: e.eventKey.slice(0, 16),
        receivedAt: e.receivedAt.toISOString(),
        attempts: e.attempts,
        failedAt: e.failedAt?.toISOString() ?? null,
        lastError: e.lastError,
      })),
    };
    return this.redactor.scrubDeep({ workspaceId: this.opts.config.workspaceId, running: [...this.locks.keys()], connectors, events });
  }

  /** Stores a connector's declared secret. Anything undeclared is refused. */
  async setSecret(connector: string, name: string, value: string): Promise<void> {
    const lc = this.connectors.get(connector);
    if (!lc) throw new Error('No such connector is loaded');
    if (!lc.connector.secrets.includes(name)) throw new Error('That connector declares no secret by that name');
    await this.vault.set(connector, name, value);
  }

  /** The admin API's bearer token: given, or kept in `admin.token` (0600), generated once. */
  adminToken(): string {
    if (this.opts.adminToken) return this.opts.adminToken;
    const path = join(ensureWorkspaceDir(this.opts.dataDir, this.opts.config.workspaceId), 'admin.token');
    if (existsSync(path)) {
      ensurePrivateFile(path);
      const t = readPrivateFile(path).toString('utf8').trim();
      if (t.length >= 32) return t;
    }
    const token = randomBytes(32).toString('base64url');
    writeFileAtomic(path, token + '\n', 0o600);
    return token;
  }

  webhookServer(): Server {
    return createWebhookServer({
      endpoints: () => this.endpoints,
      state: this.state,
      logger: this.logger,
      redactor: this.redactor,
      clock: this.clock,
      maxBodyBytes: this.opts.config.webhook?.maxBodyBytes,
      onSpooled: () => void this.drainEvents(),
    });
  }

  adminServer(): Server {
    const token = this.adminToken();
    this.redactor.add(token);
    return createAdminServer({
      status: () => this.status(),
      setSecret: this.opts.config.admin?.secretsWrite ? (c, n, v) => this.setSecret(c, n, v) : undefined,
      replayEvents: (endpoint) => {
        const n = this.state.replayFailedEvents(endpoint);
        if (n) void this.drainEvents();
        return n;
      },
      sync: (connector) => this.syncInBackground(connector),
      token,
      redactor: this.redactor,
      logger: this.logger,
    });
  }

  /** Starts the webhook and admin listeners, the scheduler and the event worker. */
  async start(): Promise<{ webhook: AddressInfo; admin: AddressInfo }> {
    const cfg = this.opts.config;
    const listen = (server: Server, port: number, host: string) =>
      new Promise<AddressInfo>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          resolve(server.address() as AddressInfo);
        });
      });
    try {
      const webhook = this.webhookServer();
      this.servers.push(webhook);
      const w = await listen(webhook, cfg.webhook?.port ?? 8787, cfg.webhook?.host ?? '127.0.0.1');
      const admin = this.adminServer();
      this.servers.push(admin);
      const a = await listen(admin, cfg.admin?.port ?? 8788, '127.0.0.1');
      this.startEventWorker();
      this.scheduler.start();
      return { webhook: w, admin: a };
    } catch (e) {
      // Nothing half-started is left behind.
      await this.closeServers();
      throw e;
    }
  }

  private async closeServers(): Promise<void> {
    const servers = this.servers;
    this.servers = [];
    await Promise.all(
      servers.map(
        (s) =>
          new Promise<void>((r) => {
            if (!s.listening) return r();
            s.close(() => r());
            s.closeIdleConnections();
          }),
      ),
    );
  }

  /** Stops taking requests at once, aborts in-flight work, waits for it to settle, closes the cache. */
  close(): Promise<void> {
    this.closing ??= (async () => {
      const servers = this.closeServers();
      this.shutdown.abort(new Error('The sidecar is shutting down'));
      await this.scheduler.stop();
      await Promise.allSettled([...this.locks.values()]);
      await this.eventWorker;
      await this.eventQueue;
      await servers;
      this.state.close();
      this.vault.close();
    })();
    return this.closing;
  }
}
