// Canary secrets for the Phase 3B connectors (gmail, calendar, stripe) never reach state.db, a log
// line, an error string, the status report or any request sent to krnl-serve — raw, URL-encoded,
// base64 or hex — even when every upstream echoes the credentials it was sent.

import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fakeCalendar, fakeGmail, fakeStripe, fakeToken, tx, upstreamFetch, type Call } from './helpers/fake-apis.js';
import { startMockKrnl, type MockKrnl } from './helpers/mock-krnl.js';
import { ManualClock, openSidecar, seedVault, tempDir } from './helpers/setup.js';

const canary = (tag: string) => `${tag}_CANARY_${randomBytes(12).toString('hex')}`;
const C = {
  gmailSecret: canary('GOCSPX'),
  gmailRefresh: canary('1//gm'),
  calSecret: canary('GOCSPX'),
  calRefresh: canary('1//cal'),
  stripeKey: canary('rk_live'),
  stripeHook: canary('whsec'),
};
const variants = (s: string) => [s, encodeURIComponent(s), Buffer.from(s).toString('base64'), Buffer.from(s).toString('base64url'), Buffer.from(s).toString('hex'), Buffer.from(`user:${s}`).toString('base64').slice(8, -4)];
const filesUnder = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(join(dir, e.name)) : [join(dir, e.name)]));

let tmp: ReturnType<typeof tempDir>;
let krnl: MockKrnl;
beforeEach(async () => {
  tmp = tempDir();
  krnl = await startMockKrnl();
  await seedVault(tmp.dir, 'ws_test', {
    'gmail/client_id': 'client-1234.apps.googleusercontent.com',
    'gmail/client_secret': C.gmailSecret,
    'gmail/refresh_token': C.gmailRefresh,
    'calendar/client_id': 'client-1234.apps.googleusercontent.com',
    'calendar/client_secret': C.calSecret,
    'calendar/refresh_token': C.calRefresh,
    'stripe/api_key': C.stripeKey,
    'stripe/webhook_secret': C.stripeHook,
  });
});
afterEach(async () => {
  await krnl.close();
  tmp.cleanup();
});

describe('Phase 3B secret scrubbing', () => {
  it('keeps every canary out of state.db, logs, errors and krnl-serve, while upstreams echo them back', async () => {
    const token = fakeToken();
    const gmail = fakeGmail();
    const calendar = fakeCalendar();
    const stripe = fakeStripe();
    gmail.add({ id: 'm1', from: 'Vercel <invoice@vercel.com>', subject: `Invoice ${C.gmailRefresh}`, at: Date.parse('2026-11-03T10:00:00Z'), plain: `Amount paid $20.00 ${C.gmailSecret}` });
    stripe.txs.push(tx('2026-11-19T10:00:00Z', 300, 'usd', { description: C.stripeKey }));
    krnl.seed('subscriptions', { Name: 'Vercel', 'Sync key': 'sub:vercel', 'Renews on': '2026-12-03' });
    const echo = (call: Call) => `${call.auth} ${call.body} ${Buffer.from(String(call.auth)).toString('base64')}`;
    let phase: 'fail' | 'ok' = 'fail';
    const up = upstreamFetch({
      token,
      gmail,
      calendar,
      stripe,
      override: (call) => {
        if (phase === 'ok') return undefined;
        // Every upstream refuses, quoting exactly what it was sent.
        if (call.url.hostname === 'oauth2.googleapis.com') return new Response(JSON.stringify({ error: 'invalid_grant', error_description: echo(call) }), { status: 400 });
        return new Response(JSON.stringify({ error: { message: echo(call) } }), { status: call.url.hostname === 'api.stripe.com' ? 401 : 500 });
      },
    });
    const logs: string[] = [];
    const { sidecar } = await openSidecar({
      dataDir: tmp.dir,
      krnl,
      clock: new ManualClock('2026-11-20T10:00:00Z'),
      connectors: { gmail: {}, calendar: {}, stripe: { config: { usdToInrRate: 85, webhook: true } } },
      egressFetch: up.fetch,
      logs,
    });
    const results = [];
    for (const [c, s] of [['gmail', 'receipts'], ['calendar', 'renewals'], ['stripe', 'fees']] as const) results.push(await sidecar.runStream(c, s));
    expect(results.map((r) => r.ok)).toEqual([false, false, false]);
    // Then everything succeeds, so rows, alerts and cursors are written too.
    phase = 'ok';
    for (const [c, s] of [['gmail', 'receipts'], ['calendar', 'renewals'], ['stripe', 'fees']] as const) results.push(await sidecar.runStream(c, s));
    expect(results.slice(3).map((r) => r.error ?? r.ok)).toEqual([true, true, true]);
    expect(krnl.rows('expenses').length).toBeGreaterThan(0);
    // The credentials did go upstream (that is their job) — and nowhere else.
    expect(up.calls.some((c) => new URLSearchParams(c.body).get('refresh_token') === C.gmailRefresh)).toBe(true);
    expect(up.calls.some((c) => c.auth === `Bearer ${C.stripeKey}`)).toBe(true);
    const errors = JSON.stringify(results) + JSON.stringify(sidecar.status());
    await sidecar.close();

    const state = filesUnder(join(tmp.dir, 'connectors', 'ws_test'))
      .filter((f) => f.includes('state.db'))
      .map((f) => readFileSync(f).toString('latin1'))
      .join('\n');
    const places = { state, logs: logs.join('\n'), errors, bodies: krnl.bodies.join('\n'), rows: JSON.stringify([...krnl.databases.values()]), messages: JSON.stringify(krnl.messages) };
    for (const secret of Object.values(C)) {
      for (const [where, text] of Object.entries(places)) {
        for (const v of variants(secret)) expect(text.includes(v), `${where} leaked ${v.slice(0, 14)}…`).toBe(false);
      }
    }
  });
});
