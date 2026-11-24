import { createHash } from 'node:crypto';
// Runs one stream (or one webhook event) of one connector inside a SyncContext, and decides what
// the run leaves behind. Cursors are staged in memory; only once every upsert and alert the run
// started has been acknowledged are they committed — with the success — in one transaction. Any
// failure leaves the old cursors in place, so the next run replays the same work idempotently.

import type { Alert, Cell, Connector, CursorStore, ExpectValue, Row, RowQuery, SyncContext } from '../sdk.js';
import type { Clock } from './clock.js';
import { dayIn } from './dates.js';
import { createEgressFetch, type Resolver } from './egress.js';
import type { Logger, Redactor } from './redact.js';
import { backoffMs, type Sleep } from './retry.js';
import type { KrnlSinks } from './sinks.js';
import type { StateStore } from './state.js';
import type { Vault } from './vault.js';

export const HEALTH_AFTER_FAILURES = 3;
export const RETRY_BASE_MS = 30_000;
export const RETRY_CAP_MS = 3_600_000;
const DEFAULT_CURSOR = 'default';
/** The cursor namespace every webhook endpoint of a connector shares. */
export const WEBHOOK_CURSORS = 'webhook';

/** A stable, non-reversible 16-hex tag for a workspace id. */
export const workspaceTagOf = (workspaceId: string): string => createHash('sha256').update(`krnl-workspace\0${workspaceId}`, 'utf8').digest('hex').slice(0, 16);

export interface LoadedConnector {
  connector: Connector<any>;
  config: unknown;
}

/** Test hooks. `beforeCommit` runs after every sink acked and before cursors commit; whatever it
 * throws escapes the runner unrecorded, as if the process had died at that instant. */
export interface Faults {
  beforeCommit?(connector: string, stream: string): void;
}

export interface RunnerDeps {
  state: StateStore;
  vault: Vault;
  sinks: KrnlSinks;
  redactor: Redactor;
  logger: Logger;
  clock: Clock;
  egress?: { allowLoopbackHttp?: boolean; fetchImpl?: typeof fetch; resolve?: Resolver; timeoutMs?: number; sleep?: Sleep };
  /** Aborted at shutdown: every run, fetch, sink call and sleep stops. */
  signal?: AbortSignal;
  random?: () => number;
  runTimeoutMs?: number;
  faults?: Faults;
}

export interface RunResult {
  connector: string;
  stream: string;
  ok: boolean;
  error?: string;
  consecutiveFailures: number;
}

class Crash {
  constructor(readonly cause: unknown) {}
}

export class SecretAccessError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecretAccessError';
  }
}

export class Runner {
  constructor(private readonly deps: RunnerDeps) {}

  /** Reads a declared secret of `connector`. Anything undeclared throws, set or not. */
  secretFor(connector: Connector<any>): (name: string) => Promise<string> {
    return async (name: string) => {
      if (typeof name !== 'string' || !connector.secrets.includes(name)) {
        throw new SecretAccessError(`Connector ${connector.id} did not declare a secret named "${String(name).slice(0, 64)}"`);
      }
      const v = await this.deps.vault.get(connector.id, name);
      if (v === undefined) throw new SecretAccessError(`Secret ${connector.id}/${name} is not set: run \`krnl-connectors secret set ${connector.id} ${name}\``);
      return v;
    };
  }

  /** Declared secrets of `connector`, from one vault snapshot. */
  secretsFor(connector: Connector<any>): (names: readonly string[]) => Promise<Record<string, string>> {
    return async (names: readonly string[]) => {
      if (!Array.isArray(names)) throw new SecretAccessError('Secrets are asked for by a list of names');
      for (const name of names) {
        if (typeof name !== 'string' || !connector.secrets.includes(name)) {
          throw new SecretAccessError(`Connector ${connector.id} did not declare a secret named "${String(name).slice(0, 64)}"`);
        }
      }
      return this.deps.vault.getMany(connector.id, names);
    };
  }

  async runStream(lc: LoadedConnector, stream: string): Promise<RunResult> {
    const def = lc.connector.streams?.[stream];
    if (!def) throw new Error(`Connector ${lc.connector.id} has no stream "${stream}"`);
    return this.execute(lc, stream, (ctx) => def.sync(ctx));
  }

  /**
   * Runs a spooled webhook event. Its `ctx.now` is when the delivery was received, not now. Health
   * is recorded per endpoint, but every endpoint of a connector shares one cursor namespace
   * (`webhook`), so ordering state is per target row, whichever endpoint the event came through.
   */
  async runWebhookEvent(lc: LoadedConnector, endpointId: string, event: unknown, receivedAt: Date, timeoutMs?: number): Promise<RunResult> {
    const handler = lc.connector.webhooks?.[endpointId];
    if (!handler) throw new Error(`Connector ${lc.connector.id} has no webhook "${endpointId}"`);
    return this.execute(lc, `webhook:${endpointId}`, (ctx) => handler.handle(event, ctx), receivedAt, WEBHOOK_CURSORS, timeoutMs);
  }

  /** Records a failed run (with backoff), and raises a health alert after repeated failures. */
  async fail(connector: string, stream: string, e: unknown, now = this.deps.clock.now()): Promise<RunResult> {
    const { state, redactor } = this.deps;
    const err = redactor.scrubError(e);
    const prior = state.getRun(connector, stream).consecutiveFailures;
    const next = new Date(now.getTime() + backoffMs(prior, RETRY_BASE_MS, RETRY_CAP_MS, this.deps.random));
    const failures = state.recordFailure(connector, stream, now, `${err.name}: ${err.message}`, next);
    this.deps.logger.log('error', 'Run failed', { connector, stream, error: err.message, failures, retryAt: next.toISOString() });
    if (failures >= HEALTH_AFTER_FAILURES && !this.deps.signal?.aborted) await this.healthAlert(connector, stream, failures, err.message, now);
    return { connector, stream, ok: false, error: err.message, consecutiveFailures: failures };
  }

  private async execute(
    lc: LoadedConnector,
    stream: string,
    body: (ctx: SyncContext<unknown>) => Promise<void>,
    ctxNow?: Date,
    cursorScope = stream,
    timeoutOverrideMs?: number,
  ): Promise<RunResult> {
    const { state, sinks, redactor, clock } = this.deps;
    const c = lc.connector;
    const now = clock.now();
    const log = this.deps.logger.child({ connector: c.id, stream });
    const controller = new AbortController();
    const timeoutMs = timeoutOverrideMs ?? this.deps.runTimeoutMs ?? 10 * 60_000;
    const timer = setTimeout(() => controller.abort(new Error('The run took too long')), timeoutMs);
    timer.unref?.();
    const shutdown = this.deps.signal;
    const onShutdown = () => controller.abort(new Error('The sidecar is shutting down'));
    if (shutdown?.aborted) onShutdown();
    shutdown?.addEventListener('abort', onShutdown, { once: true });
    const staged = new Map<string, unknown>();
    const pending = new Set<Promise<unknown>>();
    const track = <T>(p: Promise<T>): Promise<T> => {
      pending.add(p);
      p.catch(() => {});
      return p;
    };

    const cursor: CursorStore = {
      async get<T>(key = DEFAULT_CURSOR) {
        if (staged.has(key)) return structuredClone(staged.get(key)) as T;
        return state.getCursor<T>(c.id, cursorScope, key);
      },
      set<T>(value: T, key = DEFAULT_CURSOR) {
        staged.set(key, structuredClone(value));
      },
      async checkpoint<T>(value: T, key = DEFAULT_CURSOR) {
        if (controller.signal.aborted) throw controller.signal.reason ?? new Error('The run was aborted');
        const v = structuredClone(value);
        state.putCursor(c.id, cursorScope, key, v, now);
        staged.set(key, v);
      },
    };

    const ctx: SyncContext<unknown> = {
      config: lc.config,
      now: ctxNow ?? now,
      signal: controller.signal,
      lastSuccessAt: state.getRun(c.id, stream).lastSuccessAt,
      secret: this.secretFor(c),
      secrets: this.secretsFor(c),
      workspaceTag: workspaceTagOf(this.deps.vault.workspaceId),
      fetch: createEgressFetch({
        hosts: c.hosts,
        redactor,
        signal: controller.signal,
        allowLoopbackHttp: this.deps.egress?.allowLoopbackHttp,
        fetchImpl: this.deps.egress?.fetchImpl,
        resolve: this.deps.egress?.resolve,
        timeoutMs: this.deps.egress?.timeoutMs,
        sleep: this.deps.egress?.sleep,
        random: this.deps.random,
      }),
      cursor,
      rows: (target: string) => ({
        upsert: (rows: Array<{ key: string } & Record<string, Cell>>) => track(sinks.upsert(target, rows, controller.signal)),
        update: (rows: Array<{ id: string; values: Record<string, Cell>; expect?: Record<string, ExpectValue> }>) => track(sinks.update(target, rows, controller.signal)),
      }),
      query: (target: string, q?: RowQuery): Promise<Row[]> => track(sinks.query(target, q, controller.signal)),
      alert: { emit: (a: Alert) => track(sinks.emitAlert(a, now, controller.signal)) },
      log: (msg, data) => log.log('info', msg, data),
    };

    try {
      if (controller.signal.aborted) throw controller.signal.reason;
      await body(ctx);
      // A connector that forgot to await still has its writes counted before anything commits.
      const settled = await Promise.allSettled([...pending]);
      const failed = settled.find((s) => s.status === 'rejected') as PromiseRejectedResult | undefined;
      if (failed) throw failed.reason;
      try {
        this.deps.faults?.beforeCommit?.(c.id, stream);
      } catch (e) {
        throw new Crash(e);
      }
      // A run aborted (shutdown, timeout) never commits, even if its body ignored the signal.
      if (controller.signal.aborted) throw controller.signal.reason ?? new Error('The run was aborted');
      state.commitSuccess(c.id, stream, staged, now, cursorScope);
      log.log('info', 'Run finished');
      return { connector: c.id, stream, ok: true, consecutiveFailures: 0 };
    } catch (e) {
      if (e instanceof Crash) throw redactor.scrubError(e.cause);
      // Stop what the run left in flight, and wait for it to settle: a retry must never overlap
      // writes from the attempt it replaces.
      controller.abort(new Error('The run failed'));
      await Promise.allSettled([...pending]);
      return this.fail(c.id, stream, e, now);
    } finally {
      clearTimeout(timer);
      shutdown?.removeEventListener('abort', onShutdown);
    }
  }

  private async healthAlert(connector: string, stream: string, failures: number, error: string, now: Date): Promise<void> {
    try {
      await this.deps.sinks.emitAlert(
        {
          key: `health:${connector}:${dayIn(now, 'UTC')}`,
          title: `Connector ${connector} is failing`,
          body: `${connector}/${stream} has failed ${failures} times in a row. Last error: ${error}`,
          severity: 'warn',
        },
        now,
        this.deps.signal,
      );
    } catch (e) {
      this.deps.logger.log('warn', 'Could not post the health alert', { connector, error: this.deps.redactor.message(e) });
    }
  }
}
