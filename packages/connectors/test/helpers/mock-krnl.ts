// A stand-in krnl-serve: the /api/agent actions the sidecar uses, with the same envelope
// ({ result } / { error: { code, message } }), key_property upserts and post dedupe_key.

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface MockRow {
  id: string;
  values: Record<string, unknown>;
}

export interface MockMessage {
  id: string;
  text: string;
  channel?: string;
  to?: string;
  kind?: string;
  dedupe_key?: string;
}

export interface MockKrnl {
  url: string;
  server: Server;
  workspaceKey: string;
  databases: Map<string, { name: string; rows: MockRow[] }>;
  messages: MockMessage[];
  checkins: string[];
  calls: Array<{ action: string; args: Record<string, unknown> }>;
  /** Every raw request body received, verbatim. */
  bodies: string[];
  /** Return a reply to answer instead of the normal handler (e.g. a 429). */
  intercept?: (action: string, args: Record<string, unknown>) => { status: number; body: unknown; headers?: Record<string, string> } | undefined;
  rows(target: 'expenses' | 'metered' | 'subscriptions'): MockRow[];
  seed(target: 'expenses' | 'metered' | 'subscriptions', values: Record<string, unknown>): MockRow;
  close(): Promise<void>;
}

export const DB_IDS = { expenses: 'db_expenses', metered: 'db_metered', subscriptions: 'db_subscriptions' } as const;

export async function startMockKrnl(opts: { workspaceKey?: string } = {}): Promise<MockKrnl> {
  const workspaceKey = opts.workspaceKey ?? 'wk_test_workspace_key_0001';
  let seq = 0;
  const databases = new Map<string, { name: string; rows: MockRow[] }>([
    [DB_IDS.expenses, { name: 'Expenses', rows: [] }],
    [DB_IDS.metered, { name: 'Metered Infra', rows: [] }],
    [DB_IDS.subscriptions, { name: 'Fixed Subscriptions', rows: [] }],
  ]);
  const mock: MockKrnl = {
    url: '',
    server: null as unknown as Server,
    workspaceKey,
    databases,
    messages: [],
    checkins: [],
    calls: [],
    bodies: [],
    rows: (t) => databases.get(DB_IDS[t])!.rows,
    seed(t, values) {
      const row = { id: `row_${++seq}`, values: { ...values } };
      databases.get(DB_IDS[t])!.rows.push(row);
      return row;
    },
    close: () => new Promise((r) => mock.server.close(() => r())),
  };

  const handle = (action: string, a: Record<string, unknown>): { status: number; body: unknown; headers?: Record<string, string> } => {
    const ok = (result: unknown) => ({ status: 200, body: { result } });
    const fail = (status: number, code: string, message: string) => ({ status, body: { error: { code, message } } });
    switch (action) {
      case 'db_schema': {
        const db = databases.get(String(a.database));
        if (!db) return fail(404, 'not_found', 'No such database');
        const names = new Set(['Sync key', 'Hard cap', 'Owner', 'Decision', ...db.rows.flatMap((r) => Object.keys(r.values))]);
        return ok({ properties: [...names].map((name) => ({ id: `prop_${name.toLowerCase().replace(/\W+/g, '_')}`, name })) });
      }
      case 'template_install':
        return ok({ installed: true, databases: { ...DB_IDS } });
      case 'db_rows_add': {
        const db = databases.get(String(a.database));
        if (!db) return fail(404, 'not_found', 'No such database');
        const rows = a.rows as Record<string, unknown>[];
        if (!Array.isArray(rows) || rows.length > 500) return fail(400, 'invalid', 'Add up to 500 rows');
        const keyProp = a.key_property as string | undefined;
        let added = 0;
        const ids: string[] = [];
        for (const values of rows) {
          const existing = keyProp ? db.rows.find((r) => r.values[keyProp] === values[keyProp]) : undefined;
          if (existing) {
            Object.assign(existing.values, values);
            ids.push(existing.id);
          } else {
            const row = { id: `row_${++seq}`, values: { ...values } };
            db.rows.push(row);
            ids.push(row.id);
            added++;
          }
        }
        return ok({ ids, batchId: `b_${seq}`, added, updated: rows.length - added });
      }
      case 'db_rows_update': {
        const db = databases.get(String(a.database));
        if (!db) return fail(404, 'not_found', 'No such database');
        const edits = a.edits as Array<{ id: string; values: Record<string, unknown> }>;
        if (!Array.isArray(edits) || edits.length === 0 || edits.length > 50) return fail(400, 'invalid', 'Edit 1 to 50 rows');
        const rows = edits.map((e) => db.rows.find((r) => r.id === e.id));
        if (rows.some((r) => !r)) return fail(404, 'not_found', 'A row is unavailable in this database');
        edits.forEach((e, i) => Object.assign(rows[i]!.values, e.values));
        return ok({ updated: edits.length, totalMatched: edits.length, cursor: null, batchId: `b_${++seq}` });
      }
      case 'db_query': {
        const db = databases.get(String(a.database));
        if (!db) return fail(404, 'not_found', 'No such database');
        const start = a.cursor ? Number(a.cursor) : 0;
        const limit = Number(a.limit ?? 100);
        const page = db.rows.slice(start, start + limit);
        const next = start + limit < db.rows.length ? String(start + limit) : null;
        return ok({ rows: page.map((r) => ({ id: r.id, values: { ...r.values } })), cursor: next, total: db.rows.length });
      }
      case 'post': {
        const key = a.dedupe_key as string | undefined;
        const prior = key ? mock.messages.find((m) => m.dedupe_key === key) : undefined;
        if (prior) return ok({ id: prior.id, deduped: true });
        const m: MockMessage = { id: `msg_${++seq}`, text: String(a.text), channel: a.channel as string, to: a.to as string, kind: a.kind as string, dedupe_key: key };
        mock.messages.push(m);
        return ok({ id: m.id });
      }
      case 'checkin':
        mock.checkins.push(String(a.doing ?? ''));
        return ok({ ok: true });
      default:
        return fail(400, 'unknown_action', `Unknown action ${action}`);
    }
  };

  mock.server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      mock.bodies.push(raw);
      const reply = (status: number, body: unknown, headers: Record<string, string> = {}) => {
        res.writeHead(status, { 'content-type': 'application/json', ...headers });
        res.end(JSON.stringify(body));
      };
      if (req.url !== '/api/agent' || req.method !== 'POST') return reply(404, { error: 'not_found' });
      if (req.headers.authorization !== `Bearer ${workspaceKey}`) return reply(401, { error: { code: 'unauthorized', message: 'Bad key' } });
      let parsed: { agent?: string; action?: string; args?: Record<string, unknown> };
      try {
        parsed = JSON.parse(raw);
      } catch {
        return reply(400, { error: { code: 'invalid', message: 'Bad JSON' } });
      }
      const action = String(parsed.action);
      const args = parsed.args ?? {};
      mock.calls.push({ action, args });
      const r = mock.intercept?.(action, args) ?? handle(action, args);
      reply(r.status, r.body, r.headers);
    });
  });
  await new Promise<void>((r) => mock.server.listen(0, '127.0.0.1', () => r()));
  mock.url = `http://127.0.0.1:${(mock.server.address() as AddressInfo).port}`;
  return mock;
}
