import { checkTarget, readTargets } from "./check.ts";
import type { Check, Target } from "./check.ts";
import { renderPage } from "./page.ts";
import type { PublicStatus } from "./page.ts";
import { currentStatus, recordCheck } from "./state.ts";
import type { TargetState } from "./state.ts";
import { withTimeout } from "./deadline.ts";
import { confirmMail, newMailState, queueNotice, reserveMail, sendMail } from "./mail.ts";
import type { MailBindings, MailState } from "./mail.ts";

const KEY = "status:v1";
const PROBE_CONCURRENCY = 5;
const TICK_DEADLINE_MS = 20_000;
const STALE_MS = 10 * 60_000;

type Snapshot = {
  scheduledAt: number;
  checkedAt: number;
  targets: Record<string, TargetState>;
  mail: MailState;
};

type Storage = {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: Snapshot): Promise<void>;
};

type MonitorBindings = MailBindings & { TARGETS: string };

export type Env = MonitorBindings & {
  STATUS: {
    idFromName(name: string): unknown;
    get(id: unknown): { fetch(request: Request): Promise<Response> };
  };
};

function targetState(snapshot: Snapshot | undefined, id: string) {
  return snapshot && Object.hasOwn(snapshot.targets, id) ? snapshot.targets[id] : undefined;
}

export class StatusMonitor {
  private readonly storage: Storage;
  private readonly env: MonitorBindings;
  private tick = Promise.resolve();

  constructor(ctx: { storage: Storage }, env: MonitorBindings) {
    this.storage = ctx.storage;
    this.env = env;
  }

  async fetch(request: Request) {
    if (request.method === "POST") {
      const scheduledAt = Number(await request.text());
      // Every scheduled request uses this object. Queue overlap before reading state.
      const tick = this.tick.then(() => withTimeout(TICK_DEADLINE_MS, (deadline) =>
        this.runChecks(scheduledAt, deadline)));
      this.tick = tick.catch(() => {});
      await tick;
      return new Response(null, { status: 204 });
    }
    return serve(request, this.env, this.storage);
  }

  private async runChecks(scheduledAt: number, deadline: AbortSignal) {
    const previous = await this.storage.get<Snapshot>(KEY);
    if (previous && previous.scheduledAt >= scheduledAt) return;

    const targets = readTargets(this.env.TARGETS);
    const checks: Check[] = [];
    for (let index = 0; index < targets.length; index += PROBE_CONCURRENCY) {
      const batch = targets.slice(index, index + PROBE_CONCURRENCY);
      checks.push(...await Promise.all(batch.map((target) => checkTarget(target, fetch, deadline))));
    }

    const checkedAt = Date.now();
    const mail = previous?.mail ?? newMailState();
    const states = targets.map((target, index) => {
      const { state, notice } = recordCheck(target, targetState(previous, target.id), checks[index], scheduledAt);
      if (notice) queueNotice(mail, target.id, notice, scheduledAt);
      return [target.id, state] as const;
    });
    const snapshot = { scheduledAt, checkedAt, targets: Object.fromEntries(states), mail };

    // Persist the reservation before making a request that might reach Resend.
    const send = !deadline.aborted && reserveMail(mail, checkedAt);
    await this.storage.put(KEY, snapshot);
    if (send && await sendMail(this.env, mail, fetch, deadline)) {
      confirmMail(mail);
      await this.storage.put(KEY, snapshot);
    }
  }
}

function publicStatus(targets: Target[], snapshot: Snapshot | undefined): PublicStatus {
  const states = targets.map(({ id, name }) => ({ name, state: targetState(snapshot, id) }));
  const iso = (value: number) => new Date(value).toISOString();
  const stale = snapshot !== undefined && Date.now() - snapshot.checkedAt > STALE_MS;
  return {
    stale,
    lastCheckedAt: snapshot ? iso(snapshot.checkedAt) : null,
    targets: states.map(({ name, state }) => ({
      name,
      status: stale ? "stale" : currentStatus(state),
      responseMs: state?.latest.responseMs ?? null,
    })),
    incidents: states.flatMap(({ name, state }) =>
      state?.incidents.map((incident) => ({ name, ...incident })) ?? [])
      .sort((a, b) => b.startedAt - a.startedAt)
      .slice(0, 10)
      .map(({ name, reason, startedAt, resolvedAt }) => ({
        name, reason, startedAt: iso(startedAt), resolvedAt: resolvedAt === null ? null : iso(resolvedAt),
      })),
  };
}

const PUBLIC_HEADERS = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };

async function serve(request: Request, env: MonitorBindings, storage: Storage) {
  const { pathname } = new URL(request.url);
  const snapshot = await storage.get<Snapshot>(KEY);
  const status = publicStatus(readTargets(env.TARGETS), snapshot);
  if (pathname === "/api/status") {
    return new Response(request.method === "HEAD" ? null : JSON.stringify(status), {
      headers: { ...PUBLIC_HEADERS, "Content-Type": "application/json" },
    });
  }
  return new Response(request.method === "HEAD" ? null : renderPage(status), {
    headers: {
      ...PUBLIC_HEADERS,
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
    },
  });
}

function monitor(env: Env) {
  return env.STATUS.get(env.STATUS.idFromName("monitor"));
}

export default {
  async fetch(request: Request, env: Env) {
    const { pathname } = new URL(request.url);
    if (pathname !== "/" && pathname !== "/api/status") {
      return new Response("Not found", { status: 404, headers: PUBLIC_HEADERS });
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method not allowed", {
        status: 405, headers: { ...PUBLIC_HEADERS, Allow: "GET, HEAD" },
      });
    }
    try {
      return await monitor(env).fetch(request);
    } catch {
      return new Response(request.method === "HEAD" ? null : "Status is temporarily unavailable.", {
        status: 503,
        headers: PUBLIC_HEADERS,
      });
    }
  },
  async scheduled(event: { scheduledTime: number }, env: Env) {
    const response = await monitor(env).fetch(new Request("https://status.internal/check", {
      method: "POST",
      body: String(event.scheduledTime),
    }));
    if (!response.ok) throw new Error("Status check failed");
  },
};
