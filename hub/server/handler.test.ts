// The HTTP layer: what /api/rpc lets through, the agent routes, and file storage.
// Runs against its own schema in the local test database, named per run, so parallel runs (and the
// other suites) never see it reset under them.
import postgres from 'postgres';
import { createHash, createHmac } from 'node:crypto';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { ddl } from './engine/sql';
import { dropSchema } from './testing';

const DB = process.env.ATLAS_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres';
const SCHEMA = `atlas_handler_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
let handle: typeof import('./handler').handle;

beforeAll(async () => {
  if (!/127\.0\.0\.1|localhost/.test(DB)) throw new Error('handler tests only run against a local database');
  const sql = postgres(DB, { max: 1, onnotice: () => {} });
  await sql.unsafe(ddl(SCHEMA));
  await sql.end();
  process.env.ATLAS_DATABASE_URL = DB;
  process.env.ATLAS_SCHEMA = SCHEMA;
  process.env.ATLAS_TOPIC_SECRET = 'handler-test-secret';
  process.env.ATLAS_REALTIME = 'off';
  process.env.ATLAS_PUBLIC_URL = 'https://atlas.test';
  process.env.WORKOS_CLIENT_ID = 'client_test';
  handle = (await import('./handler')).handle;
});

afterAll(async () => {
  delete process.env.ATLAS_SCHEMA;
  const sql = postgres(DB, { max: 1, onnotice: () => {} });
  await dropSchema(sql, SCHEMA);
  await sql.end();
});

const rpc = (calls: unknown[], headers: Record<string, string> = {}) =>
  handle(
    new Request('https://atlas.test/api/rpc', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ calls }),
    }),
  );

test('public functions answer, internal ones are hidden, and calls batch', async () => {
  const res = await rpc([
    { kind: 'query', path: 'users:me', args: {} },
    { kind: 'query', path: 'agentApi:read', args: {} },
    { kind: 'mutation', path: 'users:me', args: {} },
  ]);
  expect(res.status).toBe(200);
  const { results } = (await res.json()) as {
    results: { status: string; value?: unknown; errorMessage?: string; deps?: unknown[] }[];
  };
  expect(results[0]).toMatchObject({ status: 'success', value: null });
  expect(results[0].deps).toBeDefined();
  expect(results[1]).toMatchObject({ status: 'error' });
  expect(results[1].errorMessage).toMatch(/Could not find public function/);
  expect(results[2]).toMatchObject({ status: 'error' }); // a query is not a mutation
});

test('a bad sign-in token is refused', async () => {
  const res = await rpc([{ kind: 'query', path: 'users:me', args: {} }], { authorization: 'Bearer not-a-jwt' });
  expect(res.status).toBe(401);
});

test('a ConvexError reaches the client with its data', async () => {
  const res = await rpc([{ kind: 'mutation', path: 'users:rename', args: { name: 'x' } }]);
  const { results } = (await res.json()) as { results: { status: string; errorData?: { code?: string } }[] };
  expect(results[0]).toMatchObject({ status: 'error', errorData: { code: 'unauthenticated' } });
});

test('the agent API routes run unchanged', async () => {
  const res = await handle(new Request('https://atlas.test/api/agent', { method: 'POST', body: '{}' }));
  expect(res.status).toBe(401);
  expect(await res.json()).toMatchObject({ error: { code: 'unauthorized' } });
  const viaRewrite = await handle(
    new Request('https://atlas.test/api/handler?__path=agent', { method: 'POST', body: '{}' }),
  );
  expect(viaRewrite.status).toBe(401);
});

test('legacy files upload through a signed URL and stay private until associated', async () => {
  const { fileStorage } = await import('./files');
  const sql = postgres(DB, { max: 1 });
  const url = await fileStorage(sql, SCHEMA, 'handler-test-secret').uploadUrl({ target: 'legacy', owner: 'legacy-owner', workspace: 'legacy-workspace' });
  const path = new URL(url);
  const up = await handle(
    new Request(`https://atlas.test${path.pathname}${path.search}`, {
      method: 'POST',
      headers: { 'content-type': 'image/png' },
      body: new Uint8Array([1, 2, 3]),
    }),
  );
  expect(up.status).toBe(200);
  const { storageId } = (await up.json()) as { storageId: string };
  const { tableNumberOf } = await import('./engine/ids');
  expect(tableNumberOf(storageId)).toBe(540); // the _storage table, numbered as in Convex
  const rows = await sql.unsafe(`select doc->>'path' as path from ${SCHEMA}.documents where id=$1`, [storageId]);
  const rawPath = String(rows[0].path);
  const unsigned = await handle(new Request(`https://atlas.test/api/storage/${rawPath}`));
  expect(unsigned.status).toBe(403);
  expect(unsigned.headers.get('cache-control')).toBe('private, no-store');
  const signedAnonymous = fileStorage(sql, SCHEMA, 'handler-test-secret').publicUrl(rawPath, storageId, {
    identity: null,
  });
  expect((await handle(new Request(signedAnonymous))).status).toBe(403);
  await sql.end();
  const forged = await handle(
    new Request('https://atlas.test/api/storage/upload?exp=9999999999999&sig=nope', { method: 'POST', body: 'x' }),
  );
  expect(forged.status).toBe(403);
});

test('a signed-out caller is told no realtime topics', async () => {
  const res = await rpc([{ kind: 'query', path: 'docs:get', args: { docId: 'k570wff8kaye59qy60zjfwbjsn8fg13m' } }]);
  expect(res.status).toBe(200);
  const { results } = (await res.json()) as { results: { status: string; deps?: unknown[] }[] };
  expect(results[0].deps ?? []).toEqual([]);
});

async function signedRpc<T>(kind: 'query' | 'mutation', path: string, args: Record<string, unknown>) {
  const waiting: Promise<unknown>[] = [];
  const res = await handle(
    new Request('https://atlas.test/api/rpc', {
      method: 'POST',
      headers: { 'authorization': 'Bearer dev', 'content-type': 'application/json' },
      body: JSON.stringify({ calls: [{ kind, path, args }] }),
    }),
    {
      waitUntil: (p) => {
        waiting.push(p);
      },
    },
  );
  expect(res.status).toBe(200);
  const { results } = (await res.json()) as { results: { status: string; value: T }[] };
  expect(results[0].status).toBe('success');
  await Promise.all(waiting);
  return results[0].value;
}

test('the actual handler uploads a 5 MB document attachment, refreshes private URLs and denies unsigned access', async () => {
  const previous = process.env.ATLAS_DEV_AS;
  process.env.ATLAS_DEV_AS = 'test|file-handler-owner';
  try {
    await signedRpc('mutation', 'users:ensure', { name: 'File handler owner' });
    const workspaceId = await signedRpc<string>('mutation', 'workspaces:create', { name: 'File handler workspace' });
    const docId = await signedRpc<string>('mutation', 'docs:create', {
      workspaceId,
      title: 'Original source attachment',
    });
    const bytes = Buffer.alloc(5 * 1024 * 1024 + 17, 19);
    bytes[71] = 0xfe;
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const auth = { authorization: 'Bearer dev' };
    const start = await handle(
      new Request('https://atlas.test/api/handler?__path=attachments/start', {
        method: 'POST',
        headers: { ...auth, 'content-type': 'application/json' },
        body: JSON.stringify({
          docId,
          name: 'original-source.pdf',
          contentType: 'application/pdf',
          size: bytes.length,
          sha256,
        }),
      }),
    );
    expect(start.status).toBe(200);
    const session = (await start.json()) as { uploadId: string; uploadKey: string; chunkBytes: number };
    expect(session.chunkBytes).toBe(1024 * 1024);
    for (let index = 0, offset = 0; offset < bytes.length; index++, offset += session.chunkBytes) {
      const chunk = await handle(
        new Request(`https://atlas.test/api/handler?__path=attachments/${session.uploadId}/chunk/${index}`, {
          method: 'PUT',
          headers: { ...auth, 'x-atlas-upload-key': session.uploadKey },
          body: bytes.subarray(offset, offset + session.chunkBytes),
        }),
      );
      expect(chunk.status).toBe(200);
    }
    const finish = await handle(
      new Request(`https://atlas.test/api/attachments/${session.uploadId}/finish`, {
        method: 'POST',
        headers: { ...auth, 'x-atlas-upload-key': session.uploadKey },
      }),
    );
    expect(finish.status).toBe(200);
    const file = (await finish.json()) as {
      storageId: string;
      url: string;
      size: number;
      name: string;
      contentType: string;
    };
    expect(file).toMatchObject({ name: 'original-source.pdf', size: bytes.length, contentType: 'application/pdf' });
    expect(new URL(file.url).searchParams.get('storageId')).toBe(file.storageId);
    const signed = await handle(new Request(file.url));
    expect(signed.status).toBe(200);
    expect(signed.headers.get('cache-control')).toMatch(/^private, max-age=\d+$/);
    expect(Buffer.from(await signed.arrayBuffer())).toEqual(bytes);
    const privateMetadata = await signedRpc<{ storageId: string; url: string }>('query', 'filesAccess:read', {
      storageId: file.storageId,
    });
    expect(privateMetadata.storageId).toBe(file.storageId);
    expect((await handle(new Request(privateMetadata.url))).status).toBe(200);
    const attachments = await signedRpc<{ storageId: string }[]>('query', 'filesAccess:list', { docId });
    expect(attachments.map((attachment) => attachment.storageId)).toEqual([file.storageId]);
    const unsigned = new URL(file.url);
    unsigned.search = '';
    expect((await handle(new Request(unsigned))).status).toBe(403);
    const anonymousMetadata = await rpc([
      { kind: 'query', path: 'filesAccess:read', args: { storageId: file.storageId } },
    ]);
    expect(await anonymousMetadata.json()).toMatchObject({ results: [{ status: 'success', value: null }] });
    const hidden = await rpc([
      {
        kind: 'query',
        path: 'filesAccess:authorize',
        args: { storageId: file.storageId, credential: { tokenHash: '0'.repeat(64), agent: 'attacker' } },
      },
    ]);
    expect(await hidden.json()).toMatchObject({
      results: [{ status: 'error', errorMessage: "Could not find public function for 'filesAccess:authorize'" }],
    });
  } finally {
    if (previous === undefined) delete process.env.ATLAS_DEV_AS;
    else process.env.ATLAS_DEV_AS = previous;
  }
  // Five megabytes in chunks takes ~25 s on an idle machine and over a minute on a busy one. Timing out
  // early is worse than slow: the test keeps running and its `finally` resets ATLAS_DEV_AS under the next one.
}, 180_000);

test('attachment routes reject anonymous and invalid bearer credentials', async () => {
  const anonymous = await handle(
    new Request('https://atlas.test/api/attachments/start', { method: 'POST', body: '{}' }),
  );
  expect(anonymous.status).toBe(401);
  const invalid = await handle(
    new Request('https://atlas.test/api/attachments/start', {
      method: 'POST',
      headers: { authorization: 'Bearer invalid-token' },
      body: '{}',
    }),
  );
  expect(invalid.status).toBe(401);
});

test('public forms stream through the rewritten handler; agent HTTP and MCP share template/form dispatch', async () => {
  const previous = process.env.ATLAS_DEV_AS;
  process.env.ATLAS_DEV_AS = 'test|form-handler-owner';
  try {
    await signedRpc('mutation', 'users:ensure', { name: 'Form handler owner' });
    const workspaceId = await signedRpc<string>('mutation', 'workspaces:create', { name: 'Hidden workspace' });
    const databaseId = await signedRpc<string>('mutation', 'databases:create', {
      workspaceId,
      name: 'Hidden database',
      properties: [
        { id: 'title', name: 'Name', type: 'title' },
        { id: 'phone', name: 'Private phone', type: 'phone' },
      ],
    });
    await signedRpc('mutation', 'databaseTemplates:save', {
      databaseId,
      name: 'Inbound',
      values: { title: 'Default title' },
    });
    const formId = await signedRpc<string>('mutation', 'databaseForms:save', {
      databaseId,
      name: 'Contact',
      fields: [
        { propertyId: 'title', label: 'Your name', help: '', required: true },
        { propertyId: 'phone', label: 'Phone', help: 'Include country code', required: true },
      ],
      defaults: {},
      thankYou: 'Thanks',
    });
    await signedRpc('mutation', 'databaseForms:publish', { databaseId, formId, enabled: true });
    const forms = await signedRpc<{ token: string }[]>('query', 'databaseForms:list', { databaseId });
    const token = forms[0].token;
    const url = `https://atlas.test/api/handler?__path=forms/${token}`;
    expect((await handle(new Request(url))).status).toBe(200);
    const headers = { 'content-type': 'application/x-www-form-urlencoded', 'x-vercel-forwarded-for': '192.0.2.20' };
    const invalid = await handle(
      new Request(url, { method: 'POST', headers, body: 'title=Kept+answer&phone=call+me&_atlas_contact=' }),
    );
    expect(invalid.status).toBe(422);
    expect(await invalid.text()).toContain('value="Kept answer"');
    const good = await handle(
      new Request(url, { method: 'POST', headers, body: 'title=Kept+answer&phone=%2B1+202+555+0123&_atlas_contact=' }),
    );
    expect(good.status).toBe(200);
    const thanks = await good.text();
    let cancelled = false;
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulls++;
          controller.enqueue(new Uint8Array(300_000));
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const oversized = await handle(
      new Request(url, { method: 'POST', headers, body: stream, duplex: 'half' } as RequestInit),
    );
    expect(oversized.status).toBe(413);
    expect(await oversized.text()).toContain('too long to submit');
    expect(cancelled).toBe(true);
    expect(pulls).toBe(1);
    const honeypot = await handle(
      new Request(url, { method: 'POST', headers, body: 'title=Bot&phone=bad&_atlas_contact=bot' }),
    );
    expect(await honeypot.text()).toBe(thanks);
    const db = await signedRpc<{ database: { rowCount: number } }>('query', 'databases:get', { databaseId });
    expect(db.database.rowCount).toBe(1);
    const key = await signedRpc<{ key: string }>('mutation', 'keys:create', { workspaceId, label: 'Integrated agent' });
    for (const action of ['db_templates', 'db_forms']) {
      const http = await handle(
        new Request('https://atlas.test/api/agent', {
          method: 'POST',
          headers: { 'authorization': `Bearer ${key.key}`, 'content-type': 'application/json' },
          body: JSON.stringify({ agent: 'integration@test', action, args: { database: databaseId } }),
        }),
      );
      expect(http.status).toBe(200);
      const response = await http.json();
      expect(JSON.stringify(response)).toContain(action === 'db_templates' ? 'Inbound' : 'Contact');
      expect(JSON.stringify(response)).not.toContain(token);
      const mcp = await handle(
        new Request('https://atlas.test/api/mcp', {
          method: 'POST',
          headers: {
            'authorization': `Bearer ${key.key}`,
            'x-atlas-agent': 'integration@test',
            'content-type': 'application/json',
            'accept': 'application/json, text/event-stream',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: `atlas_${action}`, arguments: { database: databaseId } },
          }),
        }),
      );
      expect(mcp.status).toBe(200);
      const remote = await mcp.json();
      expect(remote.result.isError).not.toBe(true);
      expect(JSON.stringify(remote)).toContain(action === 'db_templates' ? 'Inbound' : 'Contact');
      expect(JSON.stringify(remote)).not.toContain(token);
    }
  } finally {
    if (previous === undefined) delete process.env.ATLAS_DEV_AS;
    else process.env.ATLAS_DEV_AS = previous;
  }
}, 60_000);

// SEC-12, end to end: a pairing flood is charged to the address the transport reports, so another
// address is not locked out; on Vercel the forwarded address is the one that counts.
const pair = (address: string | null, headers: Record<string, string> = {}) =>
  handle(
    new Request('https://atlas.test/api/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ code: 'ZZZZZZZZZZZZZZ', device: 'attacker' }),
    }),
    { remoteAddress: address },
  );
const message = async (res: Response) => ((await res.json()) as { error: { message: string } }).error.message;

test('pairing rejects oversized JSON and unmatched surrogate escapes on either backend', async () => {
  const pairBody = (body: string) => handle(new Request('https://atlas.test/api/pair', { method: 'POST', body }));
  const tooLarge = await pairBody(JSON.stringify({ code: 'ABCD', device: 'rog', pad: 'x'.repeat(2 * 1024 * 1024) }));
  expect(tooLarge.status).toBe(413);
  expect(await tooLarge.json()).toEqual({ error: { code: 'bad_request', message: 'Request body is too large' } });
  for (const body of [
    String.raw`{"code":"ABCD","device":"rog","extra":"\uD800"}`,
    String.raw`{"code":"ABCD","device":"rog","\uDC00":0}`,
  ]) {
    const invalid = await pairBody(body);
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({ error: { code: 'bad_request', message: 'Body must be JSON' } });
  }
  const valid = await pairBody(String.raw`{"code":"ABCD","device":"rog","literal":"\\uD800","paired":"\uD83D\uDE00"}`);
  expect(valid.status).toBe(403);
});

// An address gets twenty pairing tries, and one back every three seconds: the two tests below hold Date
// still while they use them up, so a slow run is not handed one back part way.
test('pairing attempts are limited per address, so a flood from one address leaves others alone', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    for (let i = 0; i < 20; i++) expect((await pair('198.51.100.9')).status).toBe(403);
    expect(await message(await pair('198.51.100.9'))).toBe('Too many tries; wait a minute');
    expect(await message(await pair('203.0.113.20'))).toMatch(/expired/);
  } finally {
    vi.useRealTimers();
  }
});

test('on Vercel the forwarded address keys the limit, not the platform socket', async () => {
  const previous = process.env.VERCEL;
  process.env.VERCEL = '1';
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const forwarded = (address: string) => pair('10.0.0.1', { 'x-vercel-forwarded-for': address });
    for (let i = 0; i < 20; i++) expect((await forwarded('198.51.100.30')).status).toBe(403);
    expect(await message(await forwarded('198.51.100.30'))).toBe('Too many tries; wait a minute');
    expect(await message(await forwarded('198.51.100.31'))).toMatch(/expired/);
  } finally {
    vi.useRealTimers();
    if (previous === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = previous;
  }
});

test('Realtime passes name only the caller’s workspaces, for people and for agent keys', async () => {
  const previous = { as: process.env.ATLAS_DEV_AS, secret: process.env.ATLAS_REALTIME_JWT_SECRET };
  process.env.ATLAS_DEV_AS = 'test|realtime-pass-owner';
  process.env.ATLAS_REALTIME_JWT_SECRET = 'realtime-test-secret';
  const passFor = (authorization?: string) =>
    handle(new Request('https://atlas.test/api/realtime-token', { method: 'POST', headers: authorization ? { authorization } : {} }));
  const claimsOf = (token: string) => {
    const [header, payload, signature] = token.split('.');
    expect(createHmac('sha256', 'realtime-test-secret').update(`${header}.${payload}`).digest('base64url')).toBe(signature);
    return JSON.parse(Buffer.from(payload, 'base64url').toString()) as Record<string, any>;
  };
  try {
    expect((await passFor()).status).toBe(401);
    expect((await passFor('Bearer atlas_not_a_key')).status).toBe(401);

    await signedRpc('mutation', 'users:ensure', { name: 'Realtime owner' });
    const workspaceId = await signedRpc<string>('mutation', 'workspaces:create', { name: 'Realtime workspace' });
    const person = (await (await passFor('Bearer dev')).json()) as { pass: { token: string; expiresAt: number } };
    const claims = claimsOf(person.pass.token);
    // The anon role: the project's other apps grant `authenticated` more than Atlas should.
    expect(claims).toMatchObject({ role: 'anon', atlas: '1' });
    expect(typeof claims.atlas_user).toBe('string');
    expect(claims.atlas_workspaces).toEqual({ [workspaceId]: true });
    expect(claims.exp - claims.iat).toBe(600);

    const { key } = await signedRpc<{ key: string }>('mutation', 'keys:create', { workspaceId, label: 'Realtime agent' });
    const agent = (await (await passFor(`Bearer ${key}`)).json()) as { pass: { token: string } };
    const agentClaims = claimsOf(agent.pass.token);
    expect(agentClaims.atlas_user).toBeUndefined();
    expect(agentClaims.atlas_workspaces).toEqual({ [workspaceId]: true });

    // The agent kit's live queries sign in with the key in their arguments, and are told the
    // topics in that workspace, so a queued run wakes the runner.
    const checkin = await handle(
      new Request('https://atlas.test/api/agent', {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ agent: 'realtime@test', action: 'checkin', args: { doing: 'listening' } }),
      }),
    );
    expect(checkin.status).toBe(200);
    const res = await rpc([{ kind: 'query', path: 'agentLive:runnerWatch', args: { token: key, agent: 'realtime@test', device: 'test' } }]);
    const { results } = (await res.json()) as { results: { status: string; deps?: { topic: string }[] }[] };
    expect(results[0].status).toBe('success');
    expect(results[0].deps?.length).toBeGreaterThan(0);
    for (const d of results[0].deps ?? []) expect(d.topic).toMatch(new RegExp(`^atlas-(g|w${workspaceId})-`));
    // The same query without a valid key is told nothing.
    const stranger = await rpc([{ kind: 'query', path: 'agentLive:runnerWatch', args: { token: 'atlas_wrong', agent: 'realtime@test', device: 'test' } }]);
    const strangerResults = ((await stranger.json()) as { results: { deps?: unknown[] }[] }).results;
    expect(strangerResults[0].deps ?? []).toEqual([]);

    // kob-498: a workspace API key gets a pass only until it expires, as its calls are refused from then.
    const projectId = await signedRpc<string>('mutation', 'projects:create', { workspaceId, name: 'Realtime project' });
    const scoped = await signedRpc<{ key: string }>('mutation', 'keys:createWorkspaceKey', { workspaceId, name: 'Scoped listener', projectIds: [projectId], level: 'read', days: 1 });
    expect((await passFor(`Bearer ${scoped.key}`)).status).toBe(200);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 25 * 60 * 60 * 1000);
    try {
      expect((await passFor(`Bearer ${scoped.key}`)).status).toBe(401);
      expect((await passFor(`Bearer ${key}`)).status).toBe(200);
    } finally {
      clock.mockRestore();
    }
    // And no key of a workspace waiting to be deleted gets one.
    const sql = postgres(DB, { max: 1, onnotice: () => {} });
    try {
      const deletion = (to: string) => sql.unsafe(`update ${SCHEMA}.documents set doc = ${to} where tbl = 'workspaces' and id = $1`, [workspaceId]);
      await deletion(`jsonb_set(doc, '{deletion}', '{"at": 1, "requestedAt": 1}')`);
      expect((await passFor(`Bearer ${key}`)).status).toBe(401);
      await deletion(`doc - 'deletion'`);
      expect((await passFor(`Bearer ${key}`)).status).toBe(200);
    } finally {
      await sql.end();
    }
  } finally {
    if (previous.as === undefined) delete process.env.ATLAS_DEV_AS;
    else process.env.ATLAS_DEV_AS = previous.as;
    if (previous.secret === undefined) delete process.env.ATLAS_REALTIME_JWT_SECRET;
    else process.env.ATLAS_REALTIME_JWT_SECRET = previous.secret;
  }
});

// SEC-11: a browser write carries an id, and a resend after a lost response returns the first result.
const writeAs = async (who: string, calls: unknown[]) => {
  process.env.ATLAS_DEV_AS = who;
  const res = await rpc(calls, { authorization: 'Bearer dev' });
  return (await res.json()) as { results: { status: string; value?: unknown; errorMessage?: string; errorData?: { code?: string } }[]; receipts?: boolean };
};
const workspacesOf = async (who: string, name: string) =>
  ((await writeAs(who, [{ kind: 'query', path: 'workspaces:mine', args: {} }])).results[0].value as { name: string }[]).filter((w) => w.name === name).length;
const opId = () => crypto.randomUUID();

test('a write resent with its id returns the first result and runs once', async () => {
  const previous = process.env.ATLAS_DEV_AS;
  try {
    await writeAs('test|receipt-a', [{ kind: 'mutation', path: 'users:ensure', args: { name: 'Receipt A' } }]);
    const create = { kind: 'mutation', path: 'workspaces:create', args: { name: 'Receipts once' }, opId: opId() };
    const first = await writeAs('test|receipt-a', [create]);
    expect(first.receipts).toBe(true);
    expect(first.results[0].status).toBe('success');
    const again = await writeAs('test|receipt-a', [create]);
    expect(again.results[0]).toEqual(first.results[0]);
    expect(await workspacesOf('test|receipt-a', 'Receipts once')).toBe(1);

    // Receipts are per caller: someone else's write with the same id is their own change.
    await writeAs('test|receipt-b', [{ kind: 'mutation', path: 'users:ensure', args: { name: 'Receipt B' } }]);
    const other = await writeAs('test|receipt-b', [create]);
    expect(other.results[0].status).toBe('success');
    expect(other.results[0].value).not.toEqual(first.results[0].value);
    expect(await workspacesOf('test|receipt-b', 'Receipts once')).toBe(1);

    // An id names one change: reused for another function it is refused.
    const reused = await writeAs('test|receipt-a', [{ kind: 'mutation', path: 'users:rename', args: { name: 'Receipt A2' }, opId: create.opId }]);
    expect(reused.results[0]).toMatchObject({ status: 'error', errorData: { code: 'bad_request' } });
  } finally {
    if (previous === undefined) delete process.env.ATLAS_DEV_AS;
    else process.env.ATLAS_DEV_AS = previous;
  }
});

test('the same write sent twice at once commits once', async () => {
  const previous = process.env.ATLAS_DEV_AS;
  try {
    await writeAs('test|receipt-race', [{ kind: 'mutation', path: 'users:ensure', args: { name: 'Receipt race' } }]);
    const create = { kind: 'mutation', path: 'workspaces:create', args: { name: 'Receipts race' }, opId: opId() };
    process.env.ATLAS_DEV_AS = 'test|receipt-race';
    const answers = await Promise.all([0, 1, 2].map(() => rpc([create], { authorization: 'Bearer dev' }).then((r) => r.json())));
    const values = answers.map((a) => (a as { results: { status: string; value: unknown }[] }).results[0]);
    for (const v of values) expect(v.status).toBe('success');
    expect(new Set(values.map((v) => v.value)).size).toBe(1);
    expect(await workspacesOf('test|receipt-race', 'Receipts race')).toBe(1);
  } finally {
    if (previous === undefined) delete process.env.ATLAS_DEV_AS;
    else process.env.ATLAS_DEV_AS = previous;
  }
});

test('a Dev Mode connection receipt keeps only the operation marker and refuses to replay a secret', async () => {
  const previous = process.env.ATLAS_DEV_AS;
  const sql = postgres(DB, { max: 1, onnotice: () => {} });
  const who = 'test|receipt-dev';
  try {
    await writeAs(who, [{ kind: 'mutation', path: 'users:ensure', args: { name: 'Receipt Dev' } }]);
    const change = async (path: string, args: object) => (await writeAs(who, [{ kind: 'mutation', path, args }])).results[0].value;
    const workspaceId = await change('workspaces:create', { name: 'Dev Mode receipts' });
    const projectId = await change('projects:create', { workspaceId, name: 'Receipt project' });
    const origin = 'https://app.test';
    const siteId = await change('devmode:saveSite', { projectId, name: 'Receipt site', origins: [origin] });
    const call = { kind: 'mutation', path: 'devmode:connect', args: { siteId, origin }, opId: opId() };
    const first = (await writeAs(who, [call])).results[0];
    expect(first.status).toBe('success');
    expect(typeof first.value).toBe('string');
    const [receipt] = await sql.unsafe(`select result = 'null'::jsonb as redacted from ${SCHEMA}.write_receipts where op_id = $1`, [call.opId]);
    expect(receipt?.redacted).toBe(true);

    // A receipt from before this rule must give the same refusal.
    await sql.unsafe(`update ${SCHEMA}.write_receipts set result = '"old-token"'::jsonb where op_id = $1`, [call.opId]);
    const malformed = (await writeAs(who, [{ ...call, args: { siteId } }])).results[0];
    expect(malformed).toMatchObject({ status: 'error', errorMessage: 'Server Error' });
    expect(malformed.errorData).toBeUndefined();

    const replay = (await writeAs(who, [call])).results[0];
    expect({ status: replay.status, code: replay.errorData?.code }).toEqual({ status: 'error', code: 'conflict' });
    expect(replay.value === undefined).toBe(true);
    expect(await sql.unsafe(`select 1 from ${SCHEMA}.documents where tbl = 'siteConnections' and doc->>'siteId' = $1`, [siteId as string])).toHaveLength(1);
    const { cleanupWriteReceipts } = await import('./engine/runtime');
    await cleanupWriteReceipts(sql as never, SCHEMA);
    const [cleaned] = await sql.unsafe(`select result = 'null'::jsonb as redacted from ${SCHEMA}.write_receipts where op_id = $1`, [call.opId]);
    expect(cleaned?.redacted).toBe(true);
  } finally {
    if (previous === undefined) delete process.env.ATLAS_DEV_AS;
    else process.env.ATLAS_DEV_AS = previous;
    await sql.end();
  }
});

test('a failed write keeps no receipt, and ids are checked', async () => {
  const previous = process.env.ATLAS_DEV_AS;
  const sql = postgres(DB, { max: 1, onnotice: () => {} });
  try {
    await writeAs('test|receipt-fail', [{ kind: 'mutation', path: 'users:ensure', args: { name: 'Receipt fail' } }]);
    const blank = { kind: 'mutation', path: 'workspaces:create', args: { name: '  ' }, opId: opId() };
    expect((await writeAs('test|receipt-fail', [blank])).results[0]).toMatchObject({ status: 'error', errorData: { code: 'bad_request' } });
    expect(await sql.unsafe(`select 1 from ${SCHEMA}.write_receipts where op_id = $1`, [blank.opId])).toHaveLength(0);
    // Nothing committed, so the same id may still carry the change once it is valid.
    const fixed = await writeAs('test|receipt-fail', [{ ...blank, args: { name: 'Receipts fixed' } }]);
    expect(fixed.results[0].status).toBe('success');

    const bad = await writeAs('test|receipt-fail', [
      { kind: 'mutation', path: 'workspaces:create', args: { name: 'x' }, opId: 'short' },
      { kind: 'query', path: 'workspaces:mine', args: {}, opId: opId() },
    ]);
    expect(bad.results.map((r) => r.errorMessage)).toEqual(['Bad call', 'Bad call']);
  } finally {
    if (previous === undefined) delete process.env.ATLAS_DEV_AS;
    else process.env.ATLAS_DEV_AS = previous;
    await sql.end();
  }
});

test('receipts older than a day are swept, newer ones kept', async () => {
  const { cleanupWriteReceipts } = await import('./engine/runtime');
  const sql = postgres(DB, { max: 1, onnotice: () => {} });
  try {
    const old = opId();
    const fresh = opId();
    await sql.unsafe(
      `insert into ${SCHEMA}.write_receipts (owner, op_id, path, result, writes, created_at) values
       ('sweep', $1, 'x:y', 'null', '[]', now() - interval '25 hours'), ('sweep', $2, 'x:y', 'null', '[]', now() - interval '23 hours')`,
      [old, fresh],
    );
    await cleanupWriteReceipts(sql as never, SCHEMA);
    const left = (await sql.unsafe(`select op_id from ${SCHEMA}.write_receipts where owner = 'sweep'`)) as unknown as { op_id: string }[];
    expect(left.map((r) => r.op_id)).toEqual([fresh]);
  } finally {
    await sql.end();
  }
});

test('sign-in codes are counted per address before WorkOS is asked: the fourth in ten minutes is refused, from any client', async () => {
  vi.stubEnv('WORKOS_API_KEY', 'sk_test_key');
  const asked: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => (asked.push(new URL(input instanceof Request ? input.url : input.toString()).pathname), Response.json({})));
  try {
    const email = (to: string, ip: string) =>
      handle(
        new Request('https://atlas.test/api/auth/email', {
          method: 'POST',
          headers: { 'origin': 'https://atlas.test', 'content-type': 'application/json' },
          body: JSON.stringify({ email: to }),
        }),
        { remoteAddress: ip },
      );
    for (let i = 0; i < 3; i++) expect((await email('limit-test@example.com', `198.51.100.${20 + i}`)).status).toBe(200);
    const refused = await email('limit-test@example.com', '198.51.100.30');
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(((await refused.json()) as { error: string }).error).toMatch(/^Too many codes have been requested for this address\. Try again in \d+ minutes\.$/);
    expect(asked).toEqual(Array(3).fill('/user_management/magic_auth'));
  } finally {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  }
});

test('GitHub setup uses the cookie from RPC and refuses it after sign-out or account switch', async () => {
  const settings = {
    ATLAS_DEV_AS: 'test|githubowner', WORKOS_API_KEY: 'test-key', GITHUB_APP_ID: '123',
    GITHUB_APP_SLUG: 'krnl', GITHUB_APP_PRIVATE_KEY: 'unused-key', GITHUB_APP_CLIENT_ID: 'github-client',
    GITHUB_APP_CLIENT_SECRET: 'test-secret', GITHUB_WEBHOOK_SECRET: 'test-webhook',
  };
  for (const [key, value] of Object.entries(settings)) vi.stubEnv(key, value);
  let revoked = false;
  let githubCalls = 0;
  // Sign-out ends the WorkOS session only for a token WorkOS signed, so the fake WorkOS signs one and serves its key.
  const workos = await generateKeyPair('RS256', { extractable: true });
  const jwk = { ...(await exportJWK(workos.publicKey)), kid: 'workos-github', alg: 'RS256', use: 'sig' };
  const fakeAccessToken = await new SignJWT({ sid: 'dev' })
    .setProtectedHeader({ alg: 'RS256', kid: 'workos-github' })
    .setIssuer('https://api.workos.com/user_management/client_test')
    .setSubject('githubowner')
    .setExpirationTime('5m')
    .sign(workos.privateKey);
  vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === '/user_management/authenticate') {
      if (typeof init?.body !== 'string') throw new Error('Missing sign-in request body');
      const { email } = JSON.parse(init.body);
      return Response.json({ user: { id: email.split('@')[0], email }, access_token: fakeAccessToken, refresh_token: 'refresh-test' });
    }
    if (url.pathname === '/sso/jwks/client_test') return Response.json({ keys: [jwk] });
    if (url.pathname === '/user_management/sessions/revoke') {
      revoked = true;
      return Response.json({});
    }
    if (url.pathname === '/user_management/users/githubowner/sessions')
      return Response.json({ data: revoked ? [] : [{ id: 'dev', status: 'active' }] });
    if (url.hostname === 'github.com' || url.hostname === 'api.github.com') {
      githubCalls++;
      return Response.json(url.hostname === 'github.com' ? { access_token: 'user-token' } : { installations: [{ id: 77 }] });
    }
    throw new Error(`Unexpected URL ${url}`);
  });
  const auth = (route: string, body: unknown, cookie = '', authorization = '') =>
    handle(new Request(`https://atlas.test/api/auth/${route}`, {
      method: 'POST', headers: { origin: 'https://atlas.test', 'content-type': 'application/json', cookie, authorization },
      body: JSON.stringify(body),
    }));
  const cookie = (res: Response, name: string) =>
    res.headers.getSetCookie().find((value) => value.startsWith(`${name}=`))?.split(';')[0] ?? '';
  try {
    await signedRpc('mutation', 'users:ensure', {});
    const workspaceId = await signedRpc<string>('mutation', 'workspaces:create', { name: 'GitHub setup' });
    const projectId = await signedRpc<string>('mutation', 'projects:create', { workspaceId, name: 'Repo' });
    const login = await auth('verify', { email: 'githubowner@example.test', code: '123456' });
    expect(login.status).toBe(200);
    const session = cookie(login, 'krnl_github_session');
    const start = await rpc([{ kind: 'mutation', path: 'github:connectUrl', args: { projectId } }], { authorization: 'Bearer dev' });
    const proof = cookie(start, 'krnl_github_setup');
    expect(proof).toMatch(/^krnl_github_setup=.+/);
    const { results } = await start.json();
    const state = new URL(results[0].value).searchParams.get('state')!;
    const callback = (active: string) => handle(new Request(
      `https://atlas.test/api/github/setup?installation_id=77&code=abc&state=${encodeURIComponent(state)}`,
      { headers: { cookie: [proof, active].filter(Boolean).join('; ') } },
    ));
    expect((await callback(session)).headers.get('location')).toMatch(/github=connected$/);
    const other = await auth('verify', { email: 'other@example.test', code: '123456' });
    expect.soft((await callback(cookie(other, 'krnl_github_session'))).headers.get('location')).toBe('/');
    const out = await auth('signout', {}, session, `Bearer ${fakeAccessToken}`);
    expect(out.status).toBe(200);
    expect.soft((await callback(cookie(out, 'krnl_github_session'))).headers.get('location')).toBe('/');
    expect.soft((await callback(session)).headers.get('location')).toBe('/');
    expect(githubCalls).toBe(2);
  } finally {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }
});
