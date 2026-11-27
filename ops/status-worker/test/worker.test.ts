import assert from "node:assert/strict";
import { test } from "node:test";
import { checkTarget, readTargets } from "../src/check.ts";
import worker, { runChecks } from "../src/index.ts";
import type { Env } from "../src/index.ts";

const START = Date.UTC(2026, 10, 28);
const INTERVAL = 120_000;
const PILOT = { id: "pilot", name: "Pilot <core> & friends", url: "https://pilot.internal.example/healthz" };
const GATEWAY = { id: "gateway", name: "Gateway", url: "https://gateway.internal.example/healthz" };

function fixture(targets = [PILOT]) {
  let stored: string | undefined;
  let writes = 0;
  let mailAvailable = true;
  const attempts: string[] = [];
  const delivered = new Map<string, string>();
  const checks = new Map<string, () => Response>();
  const env: Env = {
    STATUS: {
      async get<T>() { return stored ? JSON.parse(stored) as T : null; },
      async put(_key, value) { writes++; stored = value; },
    },
    TARGETS: JSON.stringify(targets),
    ALERT_FROM: "status@example.test",
    ALERT_TO: "operator@example.test",
    RESEND_API_KEY: "fixture-value",
  };
  const request: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    if (req.url === "https://api.resend.com/emails") {
      const key = req.headers.get("Idempotency-Key");
      assert.ok(key);
      attempts.push(key);
      if (!mailAvailable) return new Response(null, { status: 503 });
      const { text } = await req.json() as { text: string };
      if (delivered.has(key)) assert.equal(delivered.get(key), text);
      delivered.set(key, text);
      return Response.json({ id: key });
    }
    assert.ok(targets.some(({ url }) => url === req.url));
    assert.equal(req.redirect, "manual");
    assert.equal(req.cache, "no-store");
    return checks.get(req.url)?.() ?? Response.json({ ok: true });
  };
  return {
    env,
    checks,
    delivered,
    attempts,
    get writes() { return writes; },
    set mailAvailable(value: boolean) { mailAvailable = value; },
    setHealthy(healthy: boolean) { checks.set(PILOT.url, () => Response.json({ ok: healthy })); },
    run: (tick: number) => runChecks(env, START + tick * INTERVAL, request),
    fetch: (path: string, method = "GET") =>
      worker.fetch(new Request(new URL(path, "https://status.example.test"), { method }), env),
  };
}

test("opens an outage after two failures, reminds after six hours and reports recovery", async () => {
  const f = fixture([PILOT, GATEWAY]);
  f.setHealthy(false);
  await f.run(0);
  assert.equal(f.attempts.length, 0);
  assert.equal((await (await f.fetch("/api/status")).json()).targets[0].status, "investigating");

  await f.run(1);
  assert.deepEqual([...f.delivered.values()], [`${PILOT.name} is down. Health response did not report ok.`]);
  for (let tick = 2; tick <= 180; tick++) await f.run(tick);
  assert.equal(f.delivered.size, 1);
  assert.equal(f.attempts.length, 2);

  await f.run(181);
  assert.match([...f.delivered.values()][1], /is still down/);
  f.setHealthy(true);
  await f.run(182);
  assert.equal([...f.delivered.values()][2], `${PILOT.name} recovered.`);
  await f.run(183);
  assert.equal(f.delivered.size, 3);
  const { targets, incidents } = await (await f.fetch("/api/status")).json();
  assert.deepEqual(targets.map(({ status }: { status: string }) => status), ["operational", "operational"]);
  assert.equal(incidents.length, 1);
  assert.equal(incidents[0].startedAt, new Date(START).toISOString());
  assert.equal(incidents[0].resolvedAt, new Date(START + 182 * INTERVAL).toISOString());
});

test("a success between failures resets the consecutive failure count", async () => {
  const f = fixture();
  f.setHealthy(false);
  await f.run(0);
  f.setHealthy(true);
  await f.run(1);
  f.setHealthy(false);
  await f.run(2);
  assert.equal(f.attempts.length, 0);
  await f.run(3);
  assert.equal(f.delivered.size, 1);
});

test("keeps failed mail in KV and retries with the same key, even after recovery", async () => {
  const f = fixture();
  f.mailAvailable = false;
  f.setHealthy(false);
  await f.run(0);
  await assert.rejects(f.run(1), /Resend alert delivery failed/);
  assert.equal(f.writes, 2);
  assert.equal((await (await f.fetch("/api/status")).json()).targets[0].status, "outage");
  f.setHealthy(true);
  await assert.rejects(f.run(2), /Resend alert delivery failed/);
  assert.equal((await (await f.fetch("/api/status")).json()).targets[0].status, "operational");
  f.mailAvailable = true;
  await f.run(3);
  await f.run(4);
  assert.equal(f.attempts[0], f.attempts[1]);
  assert.equal(f.attempts[0], f.attempts[2]);
  assert.deepEqual([...f.delivered.values()], [
    `${PILOT.name} is down. Health response did not report ok.`,
    `${PILOT.name} recovered.`,
  ]);
  assert.equal(f.writes, 5);
});

test("writes one snapshot per new cron tick, even with many targets and flapping", async () => {
  const targets = Array.from({ length: 20 }, (_, index) => ({
    id: `service-${index}`, name: `Service ${index}`, url: `https://service-${index}.example.test/check`,
  }));
  const f = fixture(targets);
  for (let tick = 0; tick < 720; tick++) {
    for (const { url } of targets) f.checks.set(url, () => Response.json({ ok: tick % 3 === 2 }));
    await f.run(tick);
  }
  assert.equal(f.writes, 720);
  await f.run(719);
  await f.run(718);
  await f.fetch("/");
  await f.fetch("/api/status");
  assert.equal(f.writes, 720);
  assert.equal(f.delivered.size, 480);
});

test("public HTML and JSON show named services, check time and incidents without URLs", async (t) => {
  t.mock.method(Date, "now", () => START + INTERVAL + 125);
  const f = fixture();
  const initial = await f.fetch("/");
  assert.match(await initial.text(), /Awaiting first check/);
  f.checks.set(PILOT.url, () => new Response(PILOT.url, { status: 503 }));
  await f.run(0);
  await f.run(1);

  const page = await f.fetch("/");
  assert.equal(page.status, 200);
  assert.match(page.headers.get("Content-Type") ?? "", /text\/html/);
  const html = await page.text();
  assert.match(html, /<main>/);
  assert.match(html, /<h1>KRNL OS status<\/h1>/);
  assert.match(html, /<time datetime="2026-11-28T00:02:00.125Z">/);
  assert.match(html, /Pilot &lt;core&gt; &amp; friends<\/strong> · Outage/);
  assert.match(html, /Recent incidents[\s\S]*HTTP 503[\s\S]*Ongoing/);
  assert.ok(!html.includes(PILOT.url));

  const api = await f.fetch("/api/status");
  assert.equal(api.headers.get("Cache-Control"), "no-store");
  const payload = await api.text();
  assert.ok(!payload.includes(PILOT.url));
  assert.deepEqual(JSON.parse(payload), {
    lastCheckedAt: "2026-11-28T00:02:00.125Z",
    targets: [{ name: PILOT.name, status: "outage", responseMs: 0 }],
    incidents: [{
      name: PILOT.name,
      reason: "HTTP 503",
      startedAt: "2026-11-28T00:00:00.000Z",
      resolvedAt: null,
    }],
  });
  assert.equal(await (await f.fetch("/", "HEAD")).text(), "");
  assert.equal((await f.fetch("/api/status", "POST")).status, 405);
  assert.equal((await f.fetch("/healthz")).status, 404);
});

test("checks status codes, optional JSON signals, request time and errors", async (t) => {
  let now = START;
  t.mock.method(Date, "now", () => now);
  const run = (response: Response) => checkTarget(PILOT, async () => {
    now += 125;
    return response;
  });
  assert.deepEqual(await run(Response.json({ ok: true })), { error: null, responseMs: 125 });
  assert.equal((await run(Response.json({}))).error, null);
  assert.equal((await run(new Response("ready"))).error, null);
  assert.equal((await run(new Response(null, { status: 204 }))).error, null);
  assert.equal((await run(new Response('{"ok":false}'))).error, "Health response did not report ok");
  assert.equal((await run(new Response(null, { status: 302 }))).error, "HTTP 302");
  assert.equal((await run(new Response("broken", { headers: { "Content-Type": "application/json" } }))).error,
    "Invalid JSON health response");
  assert.equal((await run(new Response("x".repeat(16385)))).error, "Health response too large");
  assert.equal((await checkTarget(PILOT, async () => { throw new Error(PILOT.url); })).error, "HTTPS request failed");
});

test("rejects invalid configuration without exposing URLs", () => {
  for (const value of [
    "not JSON", "[]", JSON.stringify([PILOT, PILOT]),
    JSON.stringify([{ ...PILOT, url: PILOT.url.replace("https:", "http:") }]),
    JSON.stringify([{ ...PILOT, url: "https://user:pass@internal.example/healthz" }]),
  ]) {
    assert.throws(() => readTargets(value), /^Error: Invalid TARGETS configuration$/);
  }
});
