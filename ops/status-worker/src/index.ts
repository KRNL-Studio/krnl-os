import { checkTarget, readTargets } from "./check.ts";
import type { Check, Target } from "./check.ts";
import { renderPage } from "./page.ts";
import type { PublicStatus } from "./page.ts";
import { currentStatus, recordCheck } from "./state.ts";
import type { TargetState } from "./state.ts";

const KEY = "status:v1";
const RETRY_WINDOW = 60 * 60 * 1000;
const PROBE_CONCURRENCY = 5;

type Email = { scheduledAt: number; notices: string[] };
type Snapshot = {
  scheduledAt: number;
  checkedAt: number;
  targets: Record<string, TargetState>;
  outbox: Email[];
};

export type Env = {
  STATUS: {
    get<T>(key: string, type: "json"): Promise<T | null>;
    put(key: string, value: string): Promise<void>;
  };
  TARGETS: string;
  ALERT_FROM: string;
  ALERT_TO: string;
  RESEND_API_KEY: string;
};

async function sendEmail(env: Env, request: typeof fetch, email: Email) {
  try {
    const response = await request("https://api.resend.com/emails", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        "Content-Type": "application/json",
        "Idempotency-Key": `krnl-status/${email.scheduledAt}`,
      },
      body: JSON.stringify({
        from: env.ALERT_FROM,
        to: [env.ALERT_TO],
        subject: "KRNL OS status alert",
        text: email.notices.join("\n"),
      }),
    });
    await response.body?.cancel().catch(() => {});
    return response.ok;
  } catch {
    return false;
  }
}

function targetState(snapshot: Snapshot | null, id: string) {
  return snapshot && Object.hasOwn(snapshot.targets, id) ? snapshot.targets[id] : undefined;
}

export async function runChecks(env: Env, scheduledAt: number, request: typeof fetch = fetch) {
  const targets = readTargets(env.TARGETS);
  const previous = await env.STATUS.get<Snapshot>(KEY, "json");
  if (previous && previous.scheduledAt >= scheduledAt) return;

  const checks: Check[] = [];
  for (let index = 0; index < targets.length; index += PROBE_CONCURRENCY) {
    const batch = targets.slice(index, index + PROBE_CONCURRENCY);
    checks.push(...await Promise.all(batch.map((target) => checkTarget(target, request))));
  }
  const checkedAt = Date.now();
  const notices: string[] = [];
  const states = targets.map((target, index) => {
    const { state, notice } = recordCheck(target, targetState(previous, target.id), checks[index], scheduledAt);
    if (notice) notices.push(notice);
    return [target.id, state] as const;
  });

  // Confirm the previous send with its original idempotency key before dropping it.
  const outbox = previous?.outbox.filter((email) => scheduledAt - email.scheduledAt < RETRY_WINDOW) ?? [];
  const confirmed = !outbox.length || await sendEmail(env, request, outbox[0]);
  if (confirmed) outbox.shift();
  if (notices.length) outbox.push({ scheduledAt, notices });

  // One write commits the latest check and any new mail before delivery is attempted.
  await env.STATUS.put(KEY, JSON.stringify({
    scheduledAt,
    checkedAt,
    targets: Object.fromEntries(states),
    outbox,
  } satisfies Snapshot));

  if (!confirmed || (outbox.length && !await sendEmail(env, request, outbox[0]))) {
    throw new Error("Resend alert delivery failed");
  }
}

function publicStatus(targets: Target[], snapshot: Snapshot | null): PublicStatus {
  const states = targets.map(({ id, name }) => ({ name, state: targetState(snapshot, id) }));
  const iso = (value: number) => new Date(value).toISOString();
  return {
    lastCheckedAt: snapshot ? iso(snapshot.checkedAt) : null,
    targets: states.map(({ name, state }) => ({
      name,
      status: currentStatus(state),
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

async function serve(request: Request, env: Env) {
  const { pathname } = new URL(request.url);
  const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
  if (pathname !== "/" && pathname !== "/api/status") {
    return new Response("Not found", { status: 404, headers });
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method not allowed", { status: 405, headers: { ...headers, Allow: "GET, HEAD" } });
  }
  try {
    const snapshot = await env.STATUS.get<Snapshot>(KEY, "json");
    const status = publicStatus(readTargets(env.TARGETS), snapshot);
    if (pathname === "/api/status") {
      return new Response(request.method === "HEAD" ? null : JSON.stringify(status), {
        headers: { ...headers, "Content-Type": "application/json" },
      });
    }
    return new Response(request.method === "HEAD" ? null : renderPage(status), {
      headers: {
        ...headers,
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
      },
    });
  } catch {
    return new Response(request.method === "HEAD" ? null : "Status is temporarily unavailable.", {
      status: 503,
      headers,
    });
  }
}

export default {
  fetch: serve,
  scheduled(event: { scheduledTime: number }, env: Env) {
    return runChecks(env, event.scheduledTime);
  },
};
