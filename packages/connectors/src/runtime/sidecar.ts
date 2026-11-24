// One sidecar per workspace: opens the vault and the cache, builds the enabled connectors, binds
// their targets, and runs them — on the scheduler, from webhooks, or once on demand. Connector code
// runs in this process, never in krnl-serve, so a crashing or hanging connector cannot take the
// workspace down with it.

import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { builtinConnectors, type ConnectorFactory } from '../connectors/index.js';
import { systemClock, type Clock } from './clock.js';
import { RESERVED_CONNECTOR_ID, WORKSPACE_KEY_REF, type SidecarConfig } from './config.js';
import { Runner, type Faults, type LoadedConnector, type RunResult } from './context.js';
import { durationMs } from './duration.js';
import type { KeyProvider } from './keys.js';
import { KrnlClient } from './krnl-client.js';
import { createLogger, Redactor, type LogSink, type Logger } from './redact.js';
import type { Sleep } from './retry.js';
import { Scheduler, type ScheduledStream } from './scheduler.js';
import { KrnlSinks, resolveBindings, type Bindings } from './sinks.js';
import { StateStore } from './state.js';
import { Vault } from './vault.js';
import { createAdminServer, createWebhookServer, type WebhookEndpoint } from './webhook-server.js';

export interface SidecarOptions {
  dataDir: string;
  config: SidecarConfig;
  keyProvider: KeyProvider;
  registry?: readonly ConnectorFactory[];
  clock?: Clock;
  logSink?: LogSink;
  /** The fetch behind connectors' `ctx.fetch` (still allowlisted). */
  egressFetch?: typeof fetch;
  /** The fetch used to reach krnl-serve. */
  krnlFetch?: typeof fetch;
  sleep?: Sleep;
  random?: () => number;
  tickMs?: number;
  wakeJitterMs?: number | [number, number];
  faults?: Faults;
}

const MAX_EVENT_ATTEMPTS = 10;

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
  private bindings: Bindings | null = null;
  private eventQueue: Promise<void> = Promise.resolve();
  private servers: Server[] = [];
  private readonly opts: SidecarOptions;

  private constructor(opts: SidecarOptions, parts: { redactor: Redactor; logger: Logger; vault: Vault; state: StateStore; workspaceKey: string }) {
    this.opts = opts;
    const cfg = opts.config;
    const clock = opts.clock ?? systemClock;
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
    });
    this.runner = new Runner({
      state: this.state,
      vault: this.vault,
      sinks: this.sinks,
      redactor: this.redactor,
      logger: this.logger,
      clock,
      egress: { allowLoopbackHttp: cfg.allowLoopbackHttp, fetchImpl: opts.egressFetch, sleep: opts.sleep },
      random: opts.random,
      faults: opts.faults,
    });
    this.loadConnectors(opts.registry ?? builtinConnectors);
    this.scheduler = new Scheduler({
      streams: this.scheduledStreams(),
      run: (c, s) => this.runStream(c, s),
      lastRun: (c, s) => this.state.getRun(c, s),
      clock,
      tickMs: opts.tickMs,
      wakeJitterMs: opts.wakeJitterMs,
      random: opts.random,
      sleep: opts.sleep,
      afterRuns: () => this.afterRuns(),
      onError: (e) => this.logger.log('error', 'Scheduler error', { error: this.redactor.message(e) }),
    });
  }

  static async open(opts: SidecarOptions): Promise<Sidecar> {
    const redactor = new Redactor();
    const logger = createLogger(redactor, opts.logSink).child({ workspace: opts.config.workspaceId });
    const vault = await Vault.open({ dataDir: opts.dataDir, workspaceId: opts.config.workspaceId, keyProvider: opts.keyProvider, redactor });
    const workspaceKey = await vault.get(WORKSPACE_KEY_REF.connector, WORKSPACE_KEY_REF.name);
    if (!workspaceKey) throw new Error('No workspace key in the vault: run `krnl-connectors link`');
    const state = new StateStore({ dataDir: opts.dataDir, workspaceId: opts.config.workspaceId, redactor });
    return new Sidecar(opts, { redactor, logger, vault, state, workspaceKey });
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

  /** Binds targets to databases (once): configured ids, or burn-tracker@v1's. */
  async boot(): Promise<Bindings> {
    if (this.bindings) return this.bindings;
    const cfg = this.opts.config;
    this.bindings = await resolveBindings(this.client, { targets: cfg.targets, template: cfg.template, project: cfg.project });
    this.sinks.setBindings(this.bindings);
    return this.bindings;
  }

  async runStream(connector: string, stream: string): Promise<RunResult> {
    const lc = this.connectors.get(connector);
    if (!lc) throw new Error(`Connector "${connector}" is not loaded`);
    try {
      await this.boot();
    } catch (e) {
      const error = this.redactor.message(e);
      this.logger.log('error', 'Could not bind target databases', { error });
      return { connector, stream, ok: false, error, consecutiveFailures: this.state.getRun(connector, stream).consecutiveFailures };
    }
    return this.runner.runStream(lc, stream);
  }

  /** Every stream of every loaded connector, once, regardless of schedule. */
  async syncOnce(): Promise<RunResult[]> {
    const results: RunResult[] = [];
    for (const s of this.scheduledStreams()) results.push(await this.runStream(s.connector, s.stream));
    await this.drainEvents();
    await this.afterRuns();
    return results;
  }

  /** Processes spooled webhook events, oldest first; resolves when the queue is empty. */
  drainEvents(): Promise<void> {
    this.eventQueue = this.eventQueue.then(() => this.processPending()).catch((e) => {
      this.logger.log('error', 'Webhook processing failed', { error: this.redactor.message(e) });
    });
    return this.eventQueue;
  }

  private async processPending(): Promise<void> {
    for (const ev of this.state.pendingEvents(MAX_EVENT_ATTEMPTS)) {
      const endpoint = this.endpoints.get(ev.endpointId);
      const lc = endpoint && this.connectors.get(endpoint.connectorId);
      if (!lc) continue;
      try {
        await this.boot();
      } catch (e) {
        this.state.markEventFailed(ev.endpointId, ev.eventId, this.redactor.message(e));
        continue;
      }
      const r = await this.runner.runWebhookEvent(lc, ev.endpointId, ev.payload);
      if (r.ok) this.state.markEventProcessed(ev.endpointId, ev.eventId, this.opts.clock?.now() ?? new Date());
      else this.state.markEventFailed(ev.endpointId, ev.eventId, r.error ?? 'failed');
    }
  }

  private async afterRuns(): Promise<void> {
    await this.drainEvents();
    const failing = this.state.runs().filter((r) => r.consecutiveFailures > 0 && this.connectors.has(r.connector));
    const doing = failing.length
      ? `Connectors: ${failing.map((r) => `${r.connector}/${r.stream} failing (${r.consecutiveFailures}x)`).join(', ')}`
      : `Connectors: ${this.connectors.size} connector${this.connectors.size === 1 ? '' : 's'} healthy`;
    try {
      await this.sinks.checkin(doing);
    } catch (e) {
      this.logger.log('warn', 'Checkin failed', { error: this.redactor.message(e) });
    }
  }

  /** Health and secret names — never secret values. */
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
    return this.redactor.scrubDeep({ workspaceId: this.opts.config.workspaceId, running: this.scheduler.running(), connectors });
  }

  /** Stores a connector's declared secret. Anything undeclared is refused. */
  async setSecret(connector: string, name: string, value: string): Promise<void> {
    const lc = this.connectors.get(connector);
    if (!lc) throw new Error(`Connector "${connector}" is not loaded`);
    if (!lc.connector.secrets.includes(name)) throw new Error(`Connector ${connector} has no secret named "${name}"`);
    await this.vault.set(connector, name, value);
  }

  webhookServer(): Server {
    return createWebhookServer({
      endpoints: () => this.endpoints,
      state: this.state,
      logger: this.logger,
      redactor: this.redactor,
      clock: this.opts.clock ?? systemClock,
      maxBodyBytes: this.opts.config.webhook?.maxBodyBytes,
      onSpooled: () => void this.drainEvents(),
    });
  }

  adminServer(): Server {
    return createAdminServer({
      status: () => this.status(),
      setSecret: this.opts.config.admin?.secretsWrite ? (c, n, v) => this.setSecret(c, n, v) : undefined,
      redactor: this.redactor,
      logger: this.logger,
    });
  }

  /** Starts the webhook and admin listeners and the scheduler. */
  async start(): Promise<{ webhook: AddressInfo; admin: AddressInfo }> {
    const cfg = this.opts.config;
    const listen = (server: Server, port: number, host: string) =>
      new Promise<AddressInfo>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => resolve(server.address() as AddressInfo));
      });
    const webhook = this.webhookServer();
    const admin = this.adminServer();
    this.servers.push(webhook, admin);
    const w = await listen(webhook, cfg.webhook?.port ?? 8787, cfg.webhook?.host ?? '127.0.0.1');
    const a = await listen(admin, cfg.admin?.port ?? 8788, '127.0.0.1');
    void this.drainEvents();
    this.scheduler.start();
    return { webhook: w, admin: a };
  }

  async close(): Promise<void> {
    await this.scheduler.stop();
    await Promise.all(this.servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
    this.servers = [];
    await this.eventQueue;
    this.state.close();
  }
}
