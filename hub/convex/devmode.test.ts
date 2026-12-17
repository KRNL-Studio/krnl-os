// Dev mode: sites, connecting a browser, filing pins with screenshots through the frame's HTTP API,
// and who can see and do what. The frame itself (src/devmode/embed/frame.ts) is checked in a browser.
import { createHash } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { sha256 } from './keys';
import { setup, signIn } from '../tests/setup';
import { recordUpload } from '../server/engine/runtime';
import { TITLE_MAX, browserOf, cleanOrigin, pinTitle } from './lib/devmode';

const APP = 'https://app.example.com';
const LOCAL = 'http://localhost:5173';

/* Rohit owns the workspace and sets up ResumeGuru's app as a site. Priya and Sam are members;
   Client is a guest who can only view ResumeGuru. */
async function world() {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const ws = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  const res = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'ResumeGuru' });
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws });
  const priya = await signIn(t, 'Priya');
  await priya.mutation(api.rooms.enter, { code: display });
  const sam = await signIn(t, 'Sam');
  await sam.mutation(api.rooms.enter, { code: display });
  const guestCode = await owner.mutation(api.rooms.createCode, { workspaceId: ws, projectId: res, perms: { chat: 'view', issues: 'view', docs: 'view', boards: 'view', agents: 'none' } });
  const client = await signIn(t, 'Client');
  await client.mutation(api.rooms.enter, { code: guestCode.display });
  const members = await owner.query(api.members.list, { workspaceId: ws });
  const id = (name: string) => members.find((m) => m.member.name === name)!.member._id;
  const ids = { rohit: id('Rohit'), priya: id('Priya'), sam: id('Sam'), client: id('Client') };
  const siteId = await owner.mutation(api.devmode.saveSite, { projectId: res, name: 'ResumeGuru app', origins: [APP, `${LOCAL}/`] });

  /** The frame's call, as src/devmode/embed/frame.ts makes it. */
  const call = async (token: string, origin: string, action: string, args: Record<string, unknown> = {}) => {
    const r = await t.fetch('/api/devmode/call', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ origin, action, args }),
    });
    return { status: r.status, ...((await r.json()) as { result?: any; error?: { code: string; message: string } }) };
  };
  /** A screenshot stored as the frame's upload link would store it: granted to `target` for `owner`. */
  const shot = (owner: Id<'members'>, contentType = 'image/png', target: string = siteId) => {
    const path = `test-${Math.random().toString(36).slice(2)}`;
    const bytes = `fake ${contentType} ${path}`;
    return t.withEngine(() => recordUpload({ path, store: 'postgres', key: path, workspaceId: ws, owner, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('base64'), contentType, grant: { target, owner, workspace: ws } }));
  };
  return { t, owner, ws, res, priya, sam, client, ids, siteId, call, shot };
}

/** A pin as the overlay sends it. */
const pin = (over: Record<string, unknown> = {}) => ({
  note: 'Save does nothing\nClicked it twice and no toast appeared.',
  url: `${APP}/settings?tab=billing&token=abc123#access_token=xyz`,
  target: { tag: 'BUTTON', testId: 'save', role: 'button', name: 'Save', css: ['main form > button.primary'], rect: { x: 10, y: 20, w: 80, h: 32 }, point: { x: 0.4, y: 1.7 } },
  page: { title: 'Settings', viewport: { w: 1440, h: 900, dpr: 2 }, scrollY: 120, theme: 'dark', userAgent: 'Mozilla/5.0 (test)' },
  evidence: {
    console: [{ level: 'error', text: 'TypeError: plan is undefined', at: 1 }],
    network: [{ method: 'POST', url: '/api/settings', status: 500, ms: 182.4, at: 2 }],
    steps: [{ kind: 'click', label: 'button "Save"', at: 3 }],
  },
  build: 'a1b2c3d',
  shots: [],
  ...over,
});

/** The message of the error a call fails with. */
const why = (p: Promise<unknown>) =>
  p.then(
    () => 'no error',
    (e: Error) => {
      try {
        return (JSON.parse(e.message) as { message: string }).message;
      } catch {
        return e.message;
      }
    },
  );

test('a member connects, pins an element with screenshots, and it becomes an issue agents can read', async () => {
  const { t, owner, ws, res, priya, ids, siteId, call, shot } = await world();
  const info = await priya.query(api.devmode.connectInfo, { siteId, origin: APP });
  expect(info).toEqual({ siteId, site: 'ResumeGuru app', project: 'ResumeGuru', origin: APP, allowed: true, member: 'Priya' });
  const token = await priya.mutation(api.devmode.connect, { siteId, origin: APP });
  expect(token).toMatch(/^krnl_dev_/);

  const hello = await call(token, APP, 'hello');
  expect(hello.result).toMatchObject({ me: { name: 'Priya' }, site: { name: 'ResumeGuru app' }, project: { name: 'ResumeGuru' }, canFile: true });
  expect((await call(token, APP, 'upload')).result).toMatch(/\/api\/storage\/upload/);

  const shots = [{ storageId: await shot(ids.priya), role: 'page' }, { storageId: await shot(ids.priya, 'image/jpeg'), role: 'element' }];
  const filed = await call(token, APP, 'file', pin({ shots }));
  expect(filed.status).toBe(200);
  expect(filed.result.key).toMatch(/^[A-Z]+-1$/);
  expect(filed.result.path).toBe(`/w/${ws}/p/${res}/issues/${filed.result.issueId}`);

  // The issue reads on its own: the note, where it was, and the element, with secrets kept out of the address.
  const issue = (await owner.query(api.issues.get, { issueId: filed.result.issueId }))!;
  expect(issue.issue.title).toBe('Save does nothing');
  expect(issue.issue.labels).toEqual(['pin']);
  expect(issue.issue.folderId).toBeUndefined();
  expect(issue.issue.description).toContain('Clicked it twice and no toast appeared.');
  expect(issue.issue.description).toContain('button "Save"');
  expect(issue.issue.description).toContain(`${APP}/settings?tab=billing&token=redacted)`);
  expect(issue.issue.description).not.toContain('abc123');
  expect(issue.issue.description).not.toContain('xyz');

  // The overlay finds it again on the page; the issue shows it with both screenshots.
  const onPage = await call(token, APP, 'pins', { route: '/settings' });
  expect(onPage.result).toEqual([expect.objectContaining({ key: filed.result.key, title: 'Save does nothing', status: 'open', by: 'Priya' })]);
  expect((await call(token, APP, 'pins', { route: '/billing' })).result).toEqual([]);
  const shown = await owner.query(api.devmode.issuePins, { issueId: filed.result.issueId });
  expect(shown.pins).toHaveLength(1);
  expect(shown.pins[0]).toMatchObject({ site: 'ResumeGuru app', route: '/settings', label: 'button "Save"', build: 'a1b2c3d', by: 'Priya' });
  expect(shown.pins[0].target.point).toEqual({ x: 0.4, y: 1 });
  expect(shown.pins[0].browser).toBe('A browser');
  expect(shown.shots.map((s) => s.role).sort()).toEqual(['element', 'page']);
  expect(shown.shots.map((s) => s.name).sort()).toEqual([`${filed.result.key.toLowerCase()}-element.jpg`, `${filed.result.key.toLowerCase()}-page.png`]);

  // An agent reading the issue gets the pin, how to find the element, the evidence and the screenshots.
  const { key } = await owner.mutation(api.keys.create, { workspaceId: ws, label: 'MacBook' });
  const read = async (action: string, args: Record<string, unknown>) =>
    ((await t.query(internal.agentApi.read, { tokenHash: await sha256(key), agent: 'claude@mac', action, args })) as { result: any }).result;
  await t.mutation(internal.agentApi.call, { tokenHash: await sha256(key), agent: 'claude@mac', action: 'checkin', args: {} });
  const forAgent = await read('issue', { id: filed.result.key });
  expect(forAgent.pins).toEqual([
    expect.objectContaining({
      site: 'ResumeGuru app',
      element: 'button "Save"',
      find_by: expect.objectContaining({ test_id: 'save', role: 'button', name: 'Save' }),
      viewport: '1440x900 at 2x, dark',
      build: 'a1b2c3d',
      console: ['error: TypeError: plan is undefined'],
      requests: ['POST /api/settings → 500 in 182 ms'],
      steps: ['click: button "Save"'],
    }),
  ]);
  expect(forAgent.screenshots).toHaveLength(2);
  expect(forAgent.screenshots[0].url).toMatch(/^http/);

  // An issue without pins reads as before.
  const plain = await priya.mutation(api.issues.create, { projectId: res, title: 'Plain' });
  const plainRead = await read('issue', { id: plain.key });
  expect(plainRead.pins).toBeUndefined();
  expect(plainRead.screenshots).toBeUndefined();
});

test('a site files where it is told, to whom it is told', async () => {
  const { owner, res, priya, ids, siteId, call } = await world();
  const folder = await owner.mutation(api.folders.create, { projectId: res, name: 'QA' });
  await owner.mutation(api.devmode.saveSite, { projectId: res, siteId, name: 'ResumeGuru app', origins: [APP], folderId: folder, assigneeId: ids.priya });
  const token = await priya.mutation(api.devmode.connect, { siteId, origin: APP });
  const filed = await call(token, APP, 'file', pin());
  const issue = (await owner.query(api.issues.get, { issueId: filed.result.issueId }))!;
  expect(issue.issue.folderId).toBe(folder);
  expect(issue.issue.assigneeId).toBe(ids.priya);

  // Only owners and admins manage sites; anyone who can see issues can list them.
  expect(await why(priya.mutation(api.devmode.saveSite, { projectId: res, name: 'Mine', origins: [APP] }))).toMatch(/owner or admin/);
  expect(await why(priya.mutation(api.devmode.archiveSite, { siteId }))).toMatch(/owner or admin/);
  expect(await priya.query(api.devmode.sites, { projectId: res })).toMatchObject({ sites: [{ _id: siteId, origins: [APP] }], canManage: false });
});

test('the sites list is for everyone who can see the issues, and only they; managing is for admins', async () => {
  const { t, owner, ws, res, client, siteId } = await world();
  // A guest who can only view issues sees the connected sites, but is not offered editing.
  expect(await client.query(api.devmode.sites, { projectId: res })).toMatchObject({ sites: [{ _id: siteId, origins: [APP, LOCAL] }], canManage: false });
  expect(await owner.query(api.devmode.sites, { projectId: res })).toMatchObject({ sites: [{ _id: siteId }], canManage: true });
  // A guest who cannot see this project's issues gets an empty list, not the sites.
  const blindCode = await owner.mutation(api.rooms.createCode, { workspaceId: ws, projectId: res, perms: { chat: 'view', issues: 'none', docs: 'view', boards: 'view', agents: 'none' } });
  const blind = await signIn(t, 'Blind');
  await blind.mutation(api.rooms.enter, { code: blindCode.display });
  expect(await blind.query(api.devmode.sites, { projectId: res })).toEqual({ sites: [], canManage: false });
});

test('http is allowed only on this machine: localhost and any name under .localhost', () => {
  expect(cleanOrigin('http://localhost:5173')).toBe('http://localhost:5173');
  expect(cleanOrigin('http://app.localhost:3000')).toBe('http://app.localhost:3000');
  expect(cleanOrigin('http://admin.localhost:3000')).toBe('http://admin.localhost:3000');
  expect(cleanOrigin('http://a.b.localhost')).toBe('http://a.b.localhost');
  expect(cleanOrigin('https://app.example.com')).toBe('https://app.example.com');
  for (const bad of ['http://localhost.evil.com', 'http://evillocalhost:3000', 'http://app.localhost.example.com', 'http://.localhost', 'http://app.example.com'])
    expect(cleanOrigin(bad)).toBeNull();
});

test('a site can run on .localhost addresses over http, as it can on localhost', async () => {
  const { owner, priya, res, call } = await world();
  const siteId = await owner.mutation(api.devmode.saveSite, { projectId: res, name: 'Subdomains', origins: ['http://app.localhost:3000', 'http://admin.localhost:3000'] });
  const token = await priya.mutation(api.devmode.connect, { siteId, origin: 'http://app.localhost:3000' });
  expect((await call(token, 'http://app.localhost:3000', 'hello')).status).toBe(200);
  expect(await why(owner.mutation(api.devmode.saveSite, { projectId: res, name: 'Nested', origins: ['http://app.localhost.example.com'] }))).toMatch(/is not an origin/);
});

test('origins are exact, and a token works only from the origin it was approved on', async () => {
  const { t, owner, res, priya, siteId, call } = await world();
  for (const bad of ['http://app.example.com', 'https://app.example.com/path', 'https://user:pw@app.example.com', 'app.example.com', 'javascript:alert(1)'])
    expect(await why(owner.mutation(api.devmode.saveSite, { projectId: res, name: 'Bad', origins: [bad] }))).toMatch(/is not an origin/);
  expect(await why(owner.mutation(api.devmode.saveSite, { projectId: res, name: 'Empty', origins: [' '] }))).toMatch(/Add the address/);
  // An address belongs to one site in a project.
  expect(await why(owner.mutation(api.devmode.saveSite, { projectId: res, name: 'Copy', origins: [`${APP}/`] }))).toMatch(/already on ResumeGuru app/);
  await owner.mutation(api.devmode.saveSite, { projectId: res, siteId, name: 'ResumeGuru app', origins: [APP, LOCAL, 'https://staging.example.com'] });

  // The frame may be embedded only by the site's own origins.
  const frame = await t.fetch(`/api/devmode/frame?site=${siteId}`);
  expect(frame.status).toBe(200);
  expect(frame.headers.get('content-security-policy')).toContain(`frame-ancestors ${APP} ${LOCAL}`);
  // It leaves the site-wide policy out (vercel.json), so it carries the baseline itself.
  expect(frame.headers.get('x-content-type-options')).toBe('nosniff');
  expect(frame.headers.get('permissions-policy')).toContain('camera=()');
  expect(frame.headers.get('strict-transport-security')).toContain('includeSubDomains');
  expect(await frame.text()).toContain('"name":"ResumeGuru app"');
  const unknown = await t.fetch('/api/devmode/frame?site=nonsense');
  expect(unknown.status).toBe(404);
  expect(unknown.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
  expect(unknown.headers.get('x-content-type-options')).toBe('nosniff');

  expect(await priya.query(api.devmode.connectInfo, { siteId, origin: 'https://evil.example.com' })).toBeNull();
  expect(await why(priya.mutation(api.devmode.connect, { siteId, origin: 'https://evil.example.com' }))).toMatch(/not set up for that address/);

  const local = await priya.mutation(api.devmode.connect, { siteId, origin: LOCAL });
  expect((await call(local, LOCAL, 'hello')).status).toBe(200);
  expect((await call(local, APP, 'hello')).status).toBe(401);
  expect((await call(local, APP, 'file', pin())).status).toBe(401);
  expect((await call('krnl_dev_madeup', LOCAL, 'hello')).status).toBe(401);
  expect((await call('not-a-dev-token', LOCAL, 'hello')).status).toBe(401);

  // Taking the origin off the site stops its tokens at once.
  await owner.mutation(api.devmode.saveSite, { projectId: res, siteId, name: 'ResumeGuru app', origins: [APP] });
  expect((await call(local, LOCAL, 'hello')).status).toBe(401);
  expect((await t.fetch(`/api/devmode/frame?site=${siteId}`)).headers.get('content-security-policy')).not.toContain(LOCAL);
});

test('only people who can add issues there can connect, and access is checked again on every call', async () => {
  const { t, owner, priya, sam, client, ids, siteId, call } = await world();
  // A guest who can only view issues sees what the site is but cannot connect.
  expect(await client.query(api.devmode.connectInfo, { siteId, origin: APP })).toMatchObject({ allowed: false, member: 'Client' });
  expect(await why(client.mutation(api.devmode.connect, { siteId, origin: APP }))).toMatch(/edit access to issues/);
  // Someone outside the workspace learns nothing.
  const stranger = await signIn(t, 'Stranger');
  expect(await stranger.query(api.devmode.connectInfo, { siteId, origin: APP })).toBeNull();
  expect(await why(stranger.mutation(api.devmode.connect, { siteId, origin: APP }))).not.toBe('no error');

  // Priya drops to view only: she still sees pins, but cannot add one.
  const token = await priya.mutation(api.devmode.connect, { siteId, origin: APP });
  await owner.mutation(api.members.setAccess, { memberId: ids.priya, perms: { chat: 'edit', issues: 'view', docs: 'edit', boards: 'edit', agents: 'none' } });
  expect((await call(token, APP, 'hello')).result.canFile).toBe(false);
  const refused = await call(token, APP, 'file', pin());
  expect(refused).toMatchObject({ status: 403, error: { code: 'forbidden' } });
  expect((await call(token, APP, 'upload')).status).toBe(403);

  // Removed from the workspace, her token stops working altogether.
  await owner.mutation(api.members.remove, { memberId: ids.priya });
  expect((await call(token, APP, 'hello')).status).toBe(401);

  // Sam's own token is untouched by any of that.
  const samToken = await sam.mutation(api.devmode.connect, { siteId, origin: APP });
  expect((await call(samToken, APP, 'file', pin())).status).toBe(200);
});

test('pins on a page show only the issues each member can see', async () => {
  const { owner, res, priya, sam, ids, siteId, call } = await world();
  const priyaToken = await priya.mutation(api.devmode.connect, { siteId, origin: APP });
  const samToken = await sam.mutation(api.devmode.connect, { siteId, origin: APP });
  const open = await call(priyaToken, APP, 'file', pin({ note: 'Open one' }));
  const secret = await call(priyaToken, APP, 'file', pin({ note: 'Secret one' }));
  const dropped = await call(priyaToken, APP, 'file', pin({ note: 'Dropped one' }));

  // The secret issue moves into a folder only Priya can open; the dropped one is cancelled.
  const hr = await owner.mutation(api.folders.create, { projectId: res, name: 'HR' });
  await owner.mutation(api.folders.setAccess, { folderId: hr, members: [ids.priya] });
  await owner.mutation(api.folders.file, { kind: 'issue', id: secret.result.issueId, folderId: hr });
  await priya.mutation(api.issues.update, { issueId: dropped.result.issueId, status: 'canceled' });
  await priya.mutation(api.issues.update, { issueId: open.result.issueId, status: 'in_progress' });

  const titles = async (token: string) => ((await call(token, APP, 'pins', { route: '/settings' })).result as { title: string }[]).map((p) => p.title).sort();
  expect(await titles(priyaToken)).toEqual(['Open one', 'Secret one']);
  expect(await titles(samToken)).toEqual(['Open one']);
  expect((await call(samToken, APP, 'pins', { route: '/settings' })).result[0].status).toBe('working');

  // The issue's own pins follow the issue's access too.
  expect((await sam.query(api.devmode.issuePins, { issueId: secret.result.issueId })).pins).toEqual([]);
  expect((await priya.query(api.devmode.issuePins, { issueId: secret.result.issueId })).pins).toHaveLength(1);
});

test('disconnecting, connecting too often and removing the site each stop dev mode', async () => {
  const { t, owner, priya, siteId, call } = await world();
  // Ten connections a minute, then a pause. One comes back every six seconds, so the clock is held still
  // from the first connection to the refusal.
  vi.useFakeTimers({ toFake: ['Date'] });
  const tokens: string[] = [];
  try {
    const first = await priya.mutation(api.devmode.connect, { siteId, origin: APP });
    expect((await call(first, APP, 'disconnect')).status).toBe(200);
    expect((await call(first, APP, 'hello')).status).toBe(401);
    tokens.push(first);
    for (let i = 0; i < 9; i++) tokens.push(await priya.mutation(api.devmode.connect, { siteId, origin: APP }));
    expect(await why(priya.mutation(api.devmode.connect, { siteId, origin: APP }))).toMatch(/Too many connections/);
  } finally {
    vi.useRealTimers();
  }

  // Archiving the site ends every connection, the frame and the approval popup with it.
  expect((await call(tokens[9], APP, 'hello')).status).toBe(200);
  await owner.mutation(api.devmode.archiveSite, { siteId });
  expect((await call(tokens[9], APP, 'hello')).status).toBe(401);
  expect((await t.fetch(`/api/devmode/frame?site=${siteId}`)).status).toBe(404);
  expect(await priya.query(api.devmode.connectInfo, { siteId, origin: APP })).toBeNull();
});

test('a member keeps at most 20 live connections to a site', async () => {
  const { t, priya, ids, siteId, call } = await world();
  const token = await priya.mutation(api.devmode.connect, { siteId, origin: APP });
  await t.run(async (ctx: any) => {
    for (let i = 0; i < 25; i++)
      await ctx.db.insert('siteConnections', { workspaceId: (await ctx.db.get('sites', siteId)).workspaceId, siteId, memberId: ids.priya, origin: APP, tokenHash: `old-${i}`, expiresAt: Date.now() + 60_000 });
  });
  const newest = await priya.mutation(api.devmode.connect, { siteId, origin: APP });
  const live = await t.run(async (ctx: any) => (await ctx.db.query('siteConnections').take(100)).filter((c: any) => !c.revokedAt));
  expect(live).toHaveLength(20);
  expect((await call(token, APP, 'hello')).status).toBe(401);
  expect((await call(newest, APP, 'hello')).status).toBe(200);
});

test('a pin takes only fresh screenshots its member uploaded for its site', async () => {
  const { t, owner, ws, res, priya, ids, siteId, call, shot } = await world();
  const token = await priya.mutation(api.devmode.connect, { siteId, origin: APP });
  const other = await owner.mutation(api.devmode.saveSite, { projectId: res, name: 'Marketing site', origins: ['https://example.com'] });
  const file = (shots: unknown[]) => call(token, APP, 'file', pin({ shots }));

  expect((await file([{ storageId: await shot(ids.rohit), role: 'page' }])).error?.message).toMatch(/not uploaded for this site/);
  expect((await file([{ storageId: await shot(ids.priya, 'image/png', other), role: 'page' }])).error?.message).toMatch(/not uploaded for this site/);
  expect((await file([{ storageId: await shot(ids.priya, 'application/pdf'), role: 'page' }])).error?.message).toMatch(/PNG, JPEG or WebP/);
  expect((await file([{ storageId: 'nonsense', role: 'page' }])).error?.message).toMatch(/No such screenshot/);
  const three = [await shot(ids.priya), await shot(ids.priya), await shot(ids.priya)].map((storageId) => ({ storageId, role: 'page' }));
  expect((await file(three)).error?.message).toMatch(/At most two/);

  // An upload left for over an hour has to be taken again.
  const old = await shot(ids.priya);
  const now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(now + 2 * 60 * 60_000);
  try {
    expect((await file([{ storageId: old, role: 'page' }])).error?.message).toMatch(/too old/);
  } finally {
    vi.restoreAllMocks();
  }

  // A screenshot is claimed once: another pin cannot take it, nor can a board.
  const used = await shot(ids.priya);
  expect((await file([{ storageId: used, role: 'page' }])).status).toBe(200);
  expect((await file([{ storageId: used, role: 'page' }])).error?.message).toMatch(/belongs to something else/);
  const board = await owner.mutation(api.boards.create, { workspaceId: ws, projectId: res, name: 'Flow' });
  expect(await why(owner.mutation(api.boards.addMedia, { boardId: board, name: `${'a'.repeat(40)}.png`, storageId: used as Id<'_storage'> }))).toMatch(/belongs to another attachment/);
  // An agent placing it on a board is refused before anything could delete it.
  const { key } = await owner.mutation(api.keys.create, { workspaceId: ws, label: 'MacBook' });
  const agent = async (action: string, args: Record<string, unknown> = {}) =>
    t.mutation(internal.agentApi.call, { tokenHash: await sha256(key), agent: 'claude@mac', action, args }) as Promise<any>;
  await agent('checkin');
  const agentBoard = await agent('board_create', { name: 'Agent flow', cards: [{ title: 'A' }] });
  expect(await why(agent('board_image', { id: agentBoard.id, storageId: used }))).toMatch(/belongs to a document or an issue/);
  expect(await t.run(async (ctx: any) => !!(await ctx.db.system.get('_storage', used)))).toBe(true);
});

test('a pin in the wrong shape, off the site or without a note is refused', async () => {
  const { priya, siteId, call } = await world();
  const token = await priya.mutation(api.devmode.connect, { siteId, origin: APP });
  expect((await call(token, APP, 'file', pin({ note: '   ' }))).error?.message).toMatch(/Say what is wrong/);
  expect((await call(token, APP, 'file', pin({ url: 'https://evil.example.com/settings' }))).error?.message).toMatch(/not on this site/);
  expect((await call(token, APP, 'file', pin({ target: { tag: 'div' } }))).error?.message).toMatch(/expected shape/);
  expect((await call(token, APP, 'file', pin({ evidence: { console: 'everything', network: [], steps: [] } }))).error?.message).toMatch(/expected shape/);
  expect((await call(token, APP, 'file', { note: 'Only a note' })).error?.message).toMatch(/Send \{ note, url/);
  expect((await call(token, APP, 'launch')).error?.message).toMatch(/Unknown action/);

  // Long fields are cut to size rather than refused.
  const long = await call(token, APP, 'file', pin({ note: 'x'.repeat(500), target: { ...pin().target, name: 'y'.repeat(1000), css: Array(10).fill('div') } }));
  expect(long.status).toBe(200);
});

test('a pin names the browser it was left in', () => {
  expect(browserOf('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36')).toBe('Chrome 141 on macOS');
  expect(browserOf('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1')).toBe('Safari 18 on iOS');
  expect(browserOf('Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0')).toBe('Firefox 140 on Windows');
  expect(browserOf('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 Edg/141.0.0.0')).toBe('Edge 141 on Windows');
  expect(browserOf('curl/8.0')).toBe('A browser');
});

test('a pin title is the one written, or else the first sentence of the note', () => {
  // Written: one line, tidy.
  expect(pinTitle('  Save   does nothing ', 'whatever the note says')).toBe('Save does nothing');
  expect(pinTitle('Two\nlines here', 'note')).toBe('Two lines here');
  // Empty: the first sentence, or the first line when nothing ends a sentence sooner.
  expect(pinTitle('', 'The Save button does nothing. I clicked it twice and no toast appeared.')).toBe('The Save button does nothing');
  expect(pinTitle(undefined, 'Why does Save do nothing? It fails with a 500.')).toBe('Why does Save do nothing?');
  expect(pinTitle('   ', 'Save does nothing\nThe request fails with a 500. Nothing is shown.')).toBe('Save does nothing');
  expect(pinTitle('', '\n\n  Leading blank lines are skipped. Then more.')).toBe('Leading blank lines are skipped');
  // A full stop inside a number, a version or an abbreviation does not end the sentence.
  expect(pinTitle('', 'Total shows 1.5 instead of 2 on the invoice')).toBe('Total shows 1.5 instead of 2 on the invoice');
  expect(pinTitle('', 'e.g. the total is wrong on mobile')).toBe('e.g. the total is wrong on mobile');
  // Never empty while there is something to say.
  expect(pinTitle('', '...')).toBe('...');
  expect(pinTitle('', '   ')).toBe('');
});

test('a pin title is at most 120 characters, cut between words', () => {
  expect(TITLE_MAX).toBe(120);
  const sentence = 'The billing page takes far too long to load the invoice list for accounts with many invoices because it fetches every single page first';
  expect(sentence.length).toBeGreaterThan(TITLE_MAX);
  for (const title of [pinTitle('', sentence), pinTitle(sentence, 'note')]) {
    expect(title.length).toBeLessThanOrEqual(TITLE_MAX);
    expect(sentence.startsWith(title)).toBe(true);
    // Whole words only: the next character in the sentence is the space after the last one.
    expect(sentence[title.length]).toBe(' ');
  }
  // Exactly 120 stays whole; a word that ends exactly on the limit is kept.
  const exact = `${'a'.repeat(59)} ${'b'.repeat(60)}`;
  expect(exact).toHaveLength(120);
  expect(pinTitle('', exact)).toBe(exact);
  expect(pinTitle('', `${exact} more words`)).toBe(exact);
  // A word that crosses the limit is dropped, with the space and any comma before it.
  expect(pinTitle('', `${'a'.repeat(59)}, ${'b'.repeat(70)}`)).toBe('a'.repeat(59));
  // One enormous word can only be cut where it is, without splitting an emoji in two.
  expect(pinTitle('', 'x'.repeat(300))).toBe('x'.repeat(TITLE_MAX));
  expect(pinTitle('', `x${'\u{1F600}'.repeat(100)}`)).toBe(`x${'\u{1F600}'.repeat(59)}`);
});

test('a long note or title costs time in line with its length', () => {
  // The server reads the whole note a member sends, so a run built to make a pattern backtrack must not stall it.
  const size = 200_000;
  const cases: [string, string | undefined, string][] = [
    ['full stops in the note', undefined, '.'.repeat(size) + 'x'],
    ['full stops in the title', '.'.repeat(size) + 'x', 'note'],
    ['commas and spaces', ', '.repeat(size / 2) + 'x', 'note'],
    ['short sentences', undefined, 'a. '.repeat(size / 3)],
  ];
  for (const [name, title, note] of cases) {
    const started = performance.now();
    pinTitle(title, note);
    expect(performance.now() - started, name).toBeLessThan(500);
  }
});

test('a pin gets the title written for it, or the first sentence of its note, and the whole note is kept', async () => {
  const { owner, priya, siteId, call } = await world();
  const token = await priya.mutation(api.devmode.connect, { siteId, origin: APP });
  const filed = async (over: Record<string, unknown>) => {
    const r = await call(token, APP, 'file', pin(over));
    expect(r.status).toBe(200);
    return (await owner.query(api.issues.get, { issueId: r.result.issueId }))!.issue;
  };
  const note = 'Save does nothing when the plan is Pro. I clicked it twice and no toast appeared.';

  const written = await filed({ title: 'Save fails on Pro', note });
  expect(written.title).toBe('Save fails on Pro');
  expect(written.description).toContain(note);
  expect(written.description).toContain('Pinned in dev mode on');

  for (const title of ['', '   ', undefined]) {
    const derived = await filed({ title, note });
    expect(derived.title).toBe('Save does nothing when the plan is Pro');
    expect(derived.description).toContain(note);
  }

  // An overlay older than the title field sends none, and still files, titled from the note.
  expect((await filed({ note })).title).toBe('Save does nothing when the plan is Pro');

  // A long first sentence is cut between words, and the note keeps all of it.
  const long = `${'The settings page keeps reloading itself while I type '.repeat(4)}and then loses what I wrote.`;
  const cut = await filed({ note: long });
  expect(cut.title.length).toBeLessThanOrEqual(120);
  expect(long.startsWith(cut.title)).toBe(true);
  expect(long[cut.title.length]).toBe(' ');
  expect(cut.description).toContain(long);

  // A title that is not text is refused like any other pin in the wrong shape.
  expect((await call(token, APP, 'file', pin({ title: 42 }))).error?.message).toMatch(/expected shape/);
});

test('a site files its pins with a default priority; only someone who manages sites can set it', async () => {
  const { owner, res, priya, siteId, call } = await world();
  const token = await priya.mutation(api.devmode.connect, { siteId, origin: APP });
  const priorityOfNewPin = async () => {
    const r = await call(token, APP, 'file', pin());
    expect(r.status).toBe(200);
    return (await owner.query(api.issues.get, { issueId: r.result.issueId }))!.issue.priority;
  };
  const site = async () => (await owner.query(api.devmode.sites, { projectId: res })).sites.find((s) => s._id === siteId)!;
  const save = (who: typeof owner, priority?: number) =>
    who.mutation(api.devmode.saveSite, { projectId: res, siteId, name: 'ResumeGuru app', origins: [APP], ...(priority === undefined ? {} : { priority }) });

  // A site that never set one files with none, as before.
  expect((await site()).priority).toBeUndefined();
  expect(await priorityOfNewPin()).toBe(0);

  // Set to High (2), the next pin comes in as High, and the Dev mode page can read it back.
  await save(owner, 2);
  expect((await site()).priority).toBe(2);
  expect(await priorityOfNewPin()).toBe(2);

  // A member who cannot manage sites cannot change it, for this site or a new one.
  expect(await why(save(priya, 1))).toMatch(/owner or admin/);
  expect(await why(priya.mutation(api.devmode.saveSite, { projectId: res, name: 'Mine', origins: ['https://mine.example.com'], priority: 1 }))).toMatch(/owner or admin/);
  expect((await site()).priority).toBe(2);
  expect(await priorityOfNewPin()).toBe(2);
  expect((await owner.query(api.devmode.sites, { projectId: res })).sites).toHaveLength(1);

  // Only 0 (none) to 4 (low), whole numbers.
  for (const bad of [5, -1, 1.5]) expect(await why(save(owner, bad))).toMatch(/Priority/);
  expect((await site()).priority).toBe(2);

  // Saving without one puts the site back to none.
  await save(owner);
  expect((await site()).priority).toBeUndefined();
  expect(await priorityOfNewPin()).toBe(0);
});
