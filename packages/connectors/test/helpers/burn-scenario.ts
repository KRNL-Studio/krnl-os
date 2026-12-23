// One end-to-end sync, run the same way against the stand-in (always) and a real krnl-serve (when
// KRNL_SERVE_BIN is set): a fresh burn tracker workspace (BURN_TRACKER_TEMPLATE, or `template`); GitHub billing, a signed webhook's
// spend, burn alerts and a Gmail receipt synced by a real Sidecar; three replays; a person's own
// columns; and canary secrets that must never reach krnl-serve. It reads krnl-serve back only
// through /api/agent, so the two backends are checked by the same code.

import { createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { KrnlClient } from '../../src/runtime/krnl-client.js';
import { Redactor } from '../../src/runtime/redact.js';
import { SYNC_KEY } from '../../src/runtime/sinks.js';
import { fakeGmail, fakeToken, upstreamFetch } from './fake-apis.js';
import type { MockKrnl } from './mock-krnl.js';
import { fakeGithub, item, ManualClock, openSidecar, seedVault } from './setup.js';

/** Secrets the scenario holds in the vault. None may ever appear in krnl-serve's requests, database or logs. */
export const CANARIES = {
  'github/pat': 'ghp_CANARY_live_scenario_pat_7f3a9c1e55',
  'webhooks/cloud': 'whsec_CANARY_live_scenario_hook_4b8d2e60',
  'gmail/client_id': 'canary-client-4242.apps.googleusercontent.com',
  'gmail/client_secret': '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91c2',
  'gmail/refresh_token': '1//CANARY-live-scenario-refresh-0d4e7b',
} as const;

export interface Backend {
  url: string;
  workspaceKey: string;
}

export interface Snapshot {
  expenses: number;
  metered: number;
  subscriptions: number;
  /** Alert messages in #burn-alerts, by their title, sorted. */
  alerts: string[];
}

export interface ScenarioResult {
  snapshots: Snapshot[];
  /** Every request body the sidecar sent krnl-serve. */
  bodies: string[];
  logs: string[];
  /** The metered GitHub row and the Vercel subscription row, after the third replay. */
  meteredGithub: Record<string, unknown>;
  vercel: Record<string, unknown>;
  /** Columns each database has at the end. */
  columns: Record<string, string[]>;
  /** Every result of every sync. */
  ok: boolean;
  errors: string[];
}

const T0 = '2026-11-10T03:30:00Z'; // 09:00 in Asia/Kolkata
const CLOUD = { id: 'cloud', preset: 'generic', signatureHeader: 'X-Signature', algorithm: 'sha256', prefix: 'sha256=', provider: 'Cloud', usdToInrRate: 85, paths: { account: 'account.id', mtd: 'spend.mtd', cap: 'spend.cap', month: 'period', eventId: 'id' } };

const connectors = {
  github: { config: { owner: 'acme', ownerType: 'org', usdToInrRate: 85, currency: 'INR' } },
  webhooks: { config: { endpoints: [CLOUD] } },
  gmail: { config: { senders: ['vercel.com'] } },
  'burn-alerts': { config: { timeZone: 'Asia/Kolkata', spikeFloor: 1000, totalCap: 300000 } },
};

function usage() {
  const items = [];
  for (let d = 1; d <= 8; d++) items.push(item(`2026-11-0${d}`, 'actions', 2), item(`2026-11-0${d}`, 'copilot', 1));
  items.push(item('2026-11-09', 'actions', 60)); // a spike
  return { '2026-11': items };
}

/** Reads krnl-serve back through /api/agent, as the person's own tools would. */
export class Reader {
  readonly client: KrnlClient;
  constructor(b: Backend) {
    this.client = new KrnlClient({ url: b.url, workspaceKey: b.workspaceKey, agent: 'Connectors', redactor: new Redactor(), sleep: async () => {} });
  }
  async rows(database: string): Promise<Array<{ id: string; values: Record<string, unknown> }>> {
    const out: Array<{ id: string; values: Record<string, unknown> }> = [];
    let cursor: string | null = null;
    do {
      const page: { rows: Array<{ id: string; values: Record<string, unknown> }>; cursor: string | null } = await this.client.call('db_query', { database, limit: 200, ...(cursor ? { cursor } : {}) });
      out.push(...page.rows);
      cursor = page.cursor;
    } while (cursor);
    return out;
  }
  async columns(database: string): Promise<string[]> {
    const s = await this.client.call<{ properties: Array<{ name: string }> }>('db_schema', { database });
    return s.properties.map((p) => p.name);
  }
  /** The titles of the alerts in #burn-alerts (krnl-serve does not show a message's dedupe_key). */
  async alerts(): Promise<string[]> {
    const list = await this.client.call<Array<{ text: string; where?: string }>>('messages', { project: 'Finance', limit: 100 });
    return list
      .filter((m) => !m.where || m.where.endsWith('#burn-alerts'))
      .map((m) => /^\S+ \*\*(.+?)\*\*/.exec(m.text)?.[1])
      .filter((r): r is string => !!r)
      .sort();
  }
}

export async function runBurnScenario(backend: Backend, dataDir: string, opts: { template?: string } = {}): Promise<ScenarioResult> {
  await seedVault(dataDir, 'ws_live', { ...CANARIES });
  const gh = fakeGithub(usage());
  const gmail = fakeGmail();
  gmail.add({ id: 'v1paid', from: 'Vercel Inc. <invoice@vercel.com>', subject: 'Your Vercel receipt', at: Date.parse('2026-11-03T10:00:00Z'), plain: 'Pro plan - monthly\nAmount paid $20.00\nInvoice number: 4F2A1B3C-0007' });
  const google = upstreamFetch({ token: fakeToken(), gmail });
  const egressFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const host = new URL(input instanceof Request ? input.url : String(input)).hostname;
    return host === 'api.github.com' ? gh.fetch(input, init) : google.fetch(input, init);
  }) as typeof fetch;
  const bodies: string[] = [];
  const krnlFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (typeof init?.body === 'string') bodies.push(init.body);
    return fetch(input, init);
  }) as typeof fetch;
  const logs: string[] = [];
  const clock = new ManualClock(T0);
  const errors: string[] = [];
  const { sidecar } = await openSidecar({
    dataDir,
    workspaceId: 'ws_live',
    krnl: backend as unknown as MockKrnl,
    clock,
    connectors,
    egressFetch,
    krnlFetch,
    logs,
    config: { owner: undefined, project: 'Finance', ...(opts.template ? { template: opts.template } : {}) },
  });
  const reader = new Reader(backend);
  try {
    // Bind (template_install: all three databases, no schema change), and a person's own subscription row.
    const b = await sidecar.boot();
    await sidecar.sinks.upsert('subscriptions', [{ key: 'sub:vercel', Name: 'Vercel', 'Renews on': '2026-11-12' }]);
    // The metered GitHub row exists after one billing run; the person sets its Hard cap and Owner.
    const first = await sidecar.runStream('github', 'billing');
    if (!first.ok) errors.push(`github: ${first.error}`);
    const metered = (await reader.rows(b.metered!)).find((r) => r.values[SYNC_KEY] === 'metered:github:acme:2026-11');
    if (!metered) throw new Error('No metered GitHub row after the first billing run');
    if (!(await reader.columns(b.metered!)).includes('Hard cap')) await reader.client.call('db_property_add', { database: b.metered, property: { name: 'Hard cap', type: 'number' } });
    if (!(await reader.columns(b.metered!)).includes('Owner')) await reader.client.call('db_property_add', { database: b.metered, property: { name: 'Owner', type: 'text' } });
    await reader.client.call('db_rows_update', { database: b.metered, edits: [{ id: metered.id, values: { 'Hard cap': 5000, Owner: 'rohan' } }] });
    const sub = (await reader.rows(b.subscriptions!)).find((r) => r.values[SYNC_KEY] === 'sub:vercel')!;
    await reader.client.call('db_rows_update', { database: b.subscriptions, edits: [{ id: sub.id, values: { Owner: 'rohan' } }] });

    // A signed spend webhook, spooled and handled.
    const server = sidecar.webhookServer();
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    try {
      const body = JSON.stringify({ id: 'evt-live-1', account: { id: 'prod-main' }, spend: { mtd: 40.5, cap: 100 }, period: '2026-11' });
      const sig = `sha256=${createHmac('sha256', CANARIES['webhooks/cloud']).update(body).digest('hex')}`;
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/hooks/cloud`, { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-signature': sig } });
      if (res.status !== 200 && res.status !== 202) errors.push(`webhook answered ${res.status}`);
      await res.arrayBuffer();
      await sidecar.drainEvents();
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }

    const snapshots: Snapshot[] = [];
    for (let i = 0; i < 3; i++) {
      for (const r of await sidecar.syncOnce()) if (!r.ok) errors.push(`${r.connector}/${r.stream}: ${r.error}`);
      snapshots.push({
        expenses: (await reader.rows(b.expenses!)).length,
        metered: (await reader.rows(b.metered!)).length,
        subscriptions: (await reader.rows(b.subscriptions!)).length,
        alerts: await reader.alerts(),
      });
      clock.advance(60_000);
    }
    const columns: Record<string, string[]> = {};
    for (const t of ['expenses', 'metered', 'subscriptions']) columns[t] = await reader.columns(b[t]!);
    return {
      snapshots,
      bodies,
      logs,
      meteredGithub: (await reader.rows(b.metered!)).find((r) => r.values[SYNC_KEY] === 'metered:github:acme:2026-11')!.values,
      vercel: (await reader.rows(b.subscriptions!)).find((r) => r.values[SYNC_KEY] === 'sub:vercel')!.values,
      columns,
      ok: errors.length === 0,
      errors,
    };
  } finally {
    await sidecar.close();
  }
}
