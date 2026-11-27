import assert from "node:assert/strict";
import { test } from "node:test";
import { checkTarget, readTargets } from "../src/check.ts";
import worker, { StatusMonitor } from "../src/index.ts";
import type { TestContext } from "node:test";
import type { Env } from "../src/index.ts";

const START = Date.UTC(2026, 10, 28);
const INTERVAL = 120_000;
const PILOT = { id: "pilot", name: "Pilot <core> & friends", url: "https://pilot.internal.example/healthz" };
const GATEWAY = { id: "gateway", name: "Gateway", url: "https://gateway.internal.example/healthz" };

const DAY = 86_400_000;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function fixture(t: TestContext, targets = [PILOT]) {
  let stored: unknown;
  let clock = START;
  const setClock = (tick: number) => { clock = START + tick * INTERVAL; };
  t.mock.method(Date, "now", () => clock);
  const attempts: { key: string; at: number; text: string }[] = [];
  const delivered = new Map<string, string>();
  const dailyMail = new Map<number, number>();
  const monthlyMail = new Map<string, number>();
  const checks = new Map<string, () => Response | Promise<Response>>();
  const storage = {
    async get<T>() { return structuredClone(stored) as T | undefined; },
    async put(_key: string, value: unknown) { stored = structuredClone(value); },
  };
  const env: Env = {
    STATUS: {
      idFromName(name) { assert.equal(name, "monitor"); return name; },
      get() { return monitor; },
    },
    TARGETS: JSON.stringify(targets),
    ALERT_FROM: "status@example.test",
    ALERT_TO: "operator@example.test",
    RESEND_API_KEY: "fixture-value",
  };
  let monitor = new StatusMonitor({ storage }, env);
  let mailAvailable = true;
  let loseMailResponse = false;
  let mailHook: (() => Promise<Response>) | undefined;
  const probeRequests: Request[] = [];
  const request: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    if (req.url === "https://api.resend.com/emails") {
      const key = req.headers.get("Idempotency-Key");
      assert.ok(key);
      const { text } = await req.json() as { text: string };
      attempts.push({ key, at: clock, text });
      if (mailHook) return mailHook();
      if (!mailAvailable) return new Response(null, { status: 503 });
      if (delivered.has(key)) {
        assert.equal(delivered.get(key), text);
        return Response.json({ id: key });
      }

      const day = Math.floor(clock / DAY);
      const month = new Date(clock).toISOString().slice(0, 7);
      const sentToday = dailyMail.get(day) ?? 0;
      const sentThisMonth = monthlyMail.get(month) ?? 0;
      if (sentToday >= 100 || sentThisMonth >= 3_000) return new Response(null, { status: 429 });
      dailyMail.set(day, sentToday + 1);
      monthlyMail.set(month, sentThisMonth + 1);
      delivered.set(key, text);
      if (loseMailResponse) throw new Error("Response lost");
      return Response.json({ id: key });
    }
    assert.ok(targets.some(({ url }) => url === req.url));
    assert.equal(req.redirect, "manual");
    assert.equal(req.cache, "no-store");
    probeRequests.push(req);
    return checks.get(req.url)?.() ?? Response.json({ ok: true });
  };
  t.mock.method(globalThis, "fetch", request);
  const schedule = (tick: number) => worker.scheduled({ scheduledTime: START + tick * INTERVAL }, env);
  return {
    attempts,
    checks,
    dailyMail,
    delivered,
    monthlyMail,
    probeRequests,
    setClock,
    schedule,
    restart() { monitor = new StatusMonitor({ storage }, env); },
    advance(ms: number) { clock += ms; t.mock.timers.tick(ms); },
    set loseMailResponse(value: boolean) { loseMailResponse = value; },
    set mailAvailable(value: boolean) { mailAvailable = value; },
    set mailHook(value: () => Promise<Response>) { mailHook = value; },
    setHealthy(healthy: boolean, target = PILOT) {
      checks.set(target.url, () => Response.json({ ok: healthy }));
    },
    run(tick: number) {
      setClock(tick);
      return schedule(tick);
    },
    fetch: (path: string, method = "GET") =>
      worker.fetch(new Request(new URL(path, "https://status.example.test"), { method }), env),
    async status() {
      return (await worker.fetch(new Request("https://status.example.test/api/status"), env)).json();
    },
  };
}

test("opens an outage after two failures, reminds after six hours and reports recovery", async (t) => {
  const f = fixture(t, [PILOT, GATEWAY]);
  f.setHealthy(false);
  await f.run(0);
  assert.equal(f.attempts.length, 0);
  assert.equal((await (await f.fetch("/api/status")).json()).targets[0].status, "investigating");

  await f.run(1);
  assert.deepEqual([...f.delivered.values()], [`${PILOT.name} is down. Health response did not report ok.`]);
  for (let tick = 2; tick <= 180; tick++) await f.run(tick);
  assert.equal(f.delivered.size, 1);
  assert.equal(f.attempts.length, 1);

  await f.run(181);
  assert.match([...f.delivered.values()][1], /is still down/);
  f.setHealthy(true);
  await f.run(182);
  await f.run(183);
  assert.equal((await f.status()).targets[0].status, "outage");
  await f.run(184);
  assert.equal([...f.delivered.values()][2], `${PILOT.name} recovered.`);
  assert.equal(f.delivered.size, 3);
  const { targets, incidents } = await (await f.fetch("/api/status")).json();
  assert.deepEqual(targets.map(({ status }: { status: string }) => status), ["operational", "operational"]);
  assert.equal(incidents.length, 1);
  assert.equal(incidents[0].startedAt, new Date(START).toISOString());
  assert.equal(incidents[0].resolvedAt, new Date(START + 184 * INTERVAL).toISOString());
});

test("a success between failures resets the consecutive failure count", async (t) => {
  const f = fixture(t);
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

test("serialises overlapping failed ticks and rejects repeated and older ticks", async (t) => {
  const f = fixture(t);
  const started = deferred<void>();
  const releaseA = deferred<Response>();
  f.checks.set(PILOT.url, () => {
    started.resolve();
    return releaseA.promise;
  });
  const a = f.run(0);
  await started.promise;

  f.setHealthy(false);
  const b = f.run(1);
  const duringA = await f.status();
  assert.equal(duringA.lastCheckedAt, null);
  assert.equal(f.probeRequests.length, 1);

  releaseA.resolve(Response.json({ ok: false }));
  await Promise.all([a, b]);
  assert.equal((await f.status()).lastCheckedAt, new Date(START + INTERVAL).toISOString());
  assert.equal(f.delivered.size, 1);

  f.restart();
  await f.schedule(1);
  await f.schedule(0);
  assert.equal(f.probeRequests.length, 2);
  f.setHealthy(true);
  await f.run(2);
  const { targets, incidents } = await f.status();
  assert.equal(targets[0].status, "outage");
  assert.equal(incidents[0].startedAt, new Date(START).toISOString());
  assert.equal(incidents[0].resolvedAt, null);
  assert.equal(f.delivered.size, 1);
});

test("damps the review's fast flap and caps all targets at 20 mails per UTC day", async (t) => {
  const f = fixture(t, [PILOT, GATEWAY]);
  const third = { id: "third", name: "Third", url: "https://third.example.test/healthz" };

  for (let tick = 0; tick < 720; tick++) {
    f.setHealthy(tick % 3 === 2);
    f.setHealthy(tick % 3 === 2, GATEWAY);
    await f.run(tick);
  }
  assert.equal(f.delivered.size, 4);
  assert.equal(f.attempts.length, 4);
  assert.equal((await f.status()).targets[0].status, "outage");
  assert.equal((await f.status()).incidents.length, 2);

  const multi = fixture(t, [PILOT, GATEWAY, third]);
  for (let tick = 0; tick < 720; tick++) {
    multi.setHealthy(tick % 5 >= 2);
    multi.setHealthy((tick + 1) % 5 >= 2, GATEWAY);
    multi.setHealthy((tick + 2) % 5 >= 2, third);
    await multi.run(tick);
  }
  assert.equal(multi.attempts.length, 20);
  assert.equal(multi.delivered.size, 20);
  assert.ok(multi.attempts.every(({ at }) => at < START + DAY));
  const today = await multi.status();
  assert.equal(today.lastCheckedAt, new Date(START + 719 * INTERVAL).toISOString());
  assert.ok(today.incidents.some(({ resolvedAt }: { resolvedAt: string }) =>
    resolvedAt === today.lastCheckedAt));
  multi.restart();
  multi.setHealthy(false);
  await multi.run(720);
  assert.equal(multi.delivered.size, 21);
  const text = multi.attempts.at(-1)?.text ?? "";
  for (const { name } of [PILOT, GATEWAY, third]) assert.ok(text.includes(name));
  assert.match(text, /Pending summary: [1-9]\d* outage\(s\), [1-9]\d* recovery/);
});

test("retains a coalesced summary through the review's hour-long mail outage", async (t) => {
  const f = fixture(t);
  f.mailAvailable = false;
  for (let tick = 0; tick <= 40; tick++) {
    f.setHealthy(tick >= 2);
    f.mailAvailable = tick >= 33;
    if (tick === 33) f.restart();
    await f.run(tick);
  }
  assert.deepEqual(f.attempts.map(({ at }) => (at - START) / 60_000), [2, 4, 8, 16, 32, 48, 64, 80]);
  assert.equal(f.attempts[0].key, f.attempts[1].key);
  assert.equal(f.attempts[2].key, f.attempts[7].key);
  assert.deepEqual([...f.delivered.values()], [
    `${PILOT.name} recovered. Pending summary: 1 outage(s), 1 recovery event(s), 0 reminder(s).`,
  ]);
  await f.run(41);
  assert.equal(f.attempts.length, 8);
});

test("keeps notices while the shared provider daily and monthly quotas are exhausted", async (t) => {
  const f = fixture(t);
  f.dailyMail.set(Math.floor(START / DAY), 100);
  f.setHealthy(false);
  await f.run(0);
  await f.run(1);
  assert.equal(f.attempts.length, 1);
  assert.equal(f.delivered.size, 0);

  f.monthlyMail.set("2026-11", 3_000);
  await f.run(720);
  assert.equal(f.attempts.length, 2);
  assert.equal(f.delivered.size, 0);
  await f.run(1_440);
  assert.equal(f.attempts.length, 3);
  assert.equal(f.delivered.size, 0);

  await f.run(2_160);
  assert.equal(f.attempts.length, 4);
  assert.match([...f.delivered.values()][0], /1 outage\(s\), 0 recovery event\(s\), 3 reminder/);
});

test("failed sends use the durable daily budget", async (t) => {
  const f = fixture(t);
  f.setHealthy(false);
  f.mailAvailable = false;
  for (let tick = 0; tick < 720; tick++) {
    if (tick % 60 === 0) f.restart();
    await f.run(tick);
  }
  assert.equal(f.attempts.length, 20);
  f.mailAvailable = true;
  await f.run(720);
  assert.equal(f.attempts.length, 21);
  assert.equal(f.delivered.size, 1);
});

test("retries an accepted email whose response was lost with the same key and body", async (t) => {
  const f = fixture(t);
  f.setHealthy(false);
  f.loseMailResponse = true;
  await f.run(0);
  await f.run(1);
  assert.equal(f.delivered.size, 1);

  f.restart();
  await f.run(2);
  await f.run(3);
  assert.equal(f.attempts.length, 2);
  assert.equal(f.attempts[0].key, f.attempts[1].key);
  assert.equal(f.attempts[0].text, f.attempts[1].text);
  assert.equal(f.delivered.size, 1);
});

test("public HTML and JSON show named services, check time and incidents without URLs", async (t) => {
  const f = fixture(t);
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
  assert.match(html, /<time datetime="2026-11-28T00:02:00.000Z">/);
  assert.match(html, /Pilot &lt;core&gt; &amp; friends<\/strong> · Outage/);
  assert.match(html, /Recent incidents[\s\S]*HTTP 503[\s\S]*Ongoing/);
  assert.ok(!html.includes(PILOT.url));

  const api = await f.fetch("/api/status");
  assert.equal(api.headers.get("Cache-Control"), "no-store");
  const payload = await api.text();
  assert.ok(!payload.includes(PILOT.url));
  assert.deepEqual(JSON.parse(payload), {
    stale: false,
    lastCheckedAt: "2026-11-28T00:02:00.000Z",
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

test("shows stale monitoring in HTML and JSON after ten minutes without a completed tick", async (t) => {
  const f = fixture(t);
  await f.run(0);
  f.setClock(5);
  assert.equal((await f.status()).targets[0].status, "operational");
  f.setClock(720);
  const stale = await f.status();
  assert.equal(stale.stale, true);
  assert.equal(stale.targets[0].status, "stale");
  assert.equal(stale.lastCheckedAt, new Date(START).toISOString());
  const html = await (await f.fetch("/")).text();
  assert.match(html, /Monitoring is stale/);
  assert.doesNotMatch(html, /Operational/);

  await f.run(720);
  assert.equal((await f.status()).stale, false);
  assert.equal((await f.status()).targets[0].status, "operational");
});

test("a probe times out while waiting for headers or the response body", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture(t, [PILOT, GATEWAY]);
  const started = deferred<void>();
  f.checks.set(PILOT.url, () => new Promise<Response>(() => {}));
  f.checks.set(GATEWAY.url, () => new Response(new ReadableStream({
    pull() { started.resolve(); },
  })));
  const tick = f.run(0);
  await started.promise;
  f.advance(5_000);
  await tick;
  assert.ok(f.probeRequests.every(({ signal }) => signal.aborted));
  const { targets } = await f.status();
  assert.deepEqual(targets.map(({ status, responseMs }: { status: string; responseMs: number }) =>
    [status, responseMs]), [["investigating", 5_000], ["investigating", 5_000]]);
});

test("the total tick deadline cuts short slow mail after five-at-a-time probes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const targets = Array.from({ length: 20 }, (_, index) => ({
    id: `service-${index}`, name: `Service ${index}`, url: `https://service-${index}.example.test/check`,
  }));
  const f = fixture(t, targets);
  for (const target of targets) f.setHealthy(false, target);
  await f.run(0);

  const batches = Array.from({ length: 4 }, () => deferred<void>());
  const lastBatch = deferred<Response>();
  const never = new Promise<Response>(() => {});
  for (const [index, target] of targets.entries()) {
    f.checks.set(target.url, () => {
      const batch = Math.floor(index / 5);
      batches[batch].resolve();
      return batch === 3 ? lastBatch.promise.then((response) => response.clone()) : never;
    });
  }
  const mail = deferred<void>();
  f.mailHook = () => {
    mail.resolve();
    return never;
  };
  const tick = f.run(1);
  for (const [index, batch] of batches.entries()) {
    await batch.promise;
    assert.equal(f.probeRequests.length, 20 + 5 * (index + 1));
    if (index < 3) f.advance(5_000);
  }
  f.advance(2_000);
  lastBatch.resolve(Response.json({ ok: false }));
  await mail.promise;
  f.advance(3_000);
  await tick;

  assert.equal(Date.now(), START + INTERVAL + 20_000);
  assert.equal(f.attempts.length, 1);
  assert.equal(f.delivered.size, 0);
  const { targets: statuses, lastCheckedAt } = await f.status();
  assert.equal(lastCheckedAt, new Date(START + INTERVAL + 17_000).toISOString());
  assert.ok(statuses.every(({ status }: { status: string }) => status === "outage"));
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
