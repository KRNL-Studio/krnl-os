import { expect, test } from 'vitest';
import { api, internal } from './_generated/api';
import { sha256 } from './keys';
import { setup, signIn } from '../tests/setup';

test('agent refusals use action argument order, including numeric keys in quoted objects', async () => {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Argument ordering' });
  const { key } = await owner.mutation(api.keys.create, { workspaceId, label: 'Test device' });
  const call = async (action: string, args: string) => {
    const response = await t.fetch('/api/agent', {
      method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: `{"agent":"codex@test","action":"${action}","args":${args}}`,
    });
    expect(response.status).toBe(400);
    return (await response.json()).error.message;
  };
  expect(await call('checkin', '{"zebra":1,"alpha":2}')).toContain('"alpha", "zebra"');
  expect(await call('done', '{"ids":[{"10":1,"2":2,"a":3}]}')).toBe('No such inbox item: {"2":2,"10":1,"a":3}');
  expect(await call('done', '{"ids":[{"n":1000000000000000100}]}')).toBe('No such inbox item: {"n":1000000000000000100}');
});

test.each(['é', '$reserved', '__proto__', 'a'.repeat(1025), 'a\u001f'])('invalid argument field names answer a client error', async (field) => {
  const t = setup();
  const response = await t.fetch('/api/agent', {
    method: 'POST', headers: { authorization: 'Bearer invalid', 'content-type': 'application/json' },
    body: JSON.stringify({ agent: 'codex@test', action: 'done', args: { ids: [{ [field]: 'text' }] } }),
  });
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: { code: 'bad_request', message: 'Argument field names must use printable ASCII and contain at most 1,024 characters. They cannot start with $ or be __proto__.' } });
});

test('a lone surrogate in the request body is a JSON parse error', async () => {
  const t = setup();
  const response = await t.fetch('/api/agent', {
    method: 'POST', headers: { authorization: 'Bearer invalid', 'content-type': 'application/json' },
    body: '{"action":"done","args":{"ids":[{"\\ud800":"text"}]}}',
  });
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: { code: 'bad_request', message: 'Body must be JSON' } });
});

test('an agent key creates its member, and revocation stops later calls', async () => {
  const t = setup({ currentRunner: true });
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const { id, key } = await owner.mutation(api.keys.create, { workspaceId, label: 'Test device' });
  const tokenHash = await sha256(key);

  await expect(t.mutation(internal.agentApi.call, {
    tokenHash: 'invalid', agent: 'codex@test', action: 'checkin', args: {},
  })).rejects.toThrow(/not valid/);

  const first = await t.mutation(internal.agentApi.call, {
    tokenHash, agent: 'codex@test', action: 'checkin', args: { doing: 'testing' },
  }) as { you: string; workspace: string };
  expect(first).toMatchObject({ you: 'codex@test', workspace: 'Atlas' });
  const members = await owner.query(api.members.list, { workspaceId });
  expect(members.filter((m) => m.member.name === 'codex@test')).toHaveLength(1);

  const otherKey = await owner.mutation(api.keys.create, { workspaceId, label: 'Other device' });
  await expect(t.mutation(internal.agentApi.call, {
    tokenHash: await sha256(otherKey.key), agent: 'codex@test', action: 'checkin', args: {},
  })).rejects.toThrow(/belongs to another key/);

  await owner.mutation(api.keys.revoke, { keyId: id });
  await expect(t.mutation(internal.agentApi.call, {
    tokenHash, agent: 'codex@test', action: 'checkin', args: {},
  })).rejects.toThrow(/not valid/);
});

test('a key cannot impersonate a person or read another workspace', async () => {
  const t = setup({ currentRunner: true });
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const { key } = await owner.mutation(api.keys.create, { workspaceId, label: 'Test device' });
  const tokenHash = await sha256(key);
  await expect(t.mutation(internal.agentApi.call, {
    tokenHash, agent: 'Rohit', action: 'checkin', args: {},
  })).rejects.toThrow(/person here/);

  const other = await signIn(t, 'Priya');
  await other.mutation(api.workspaces.create, { name: 'Private' });
  const result = await t.mutation(internal.agentApi.call, {
    tokenHash, agent: 'codex@test', action: 'projects', args: {},
  }) as unknown[];
  expect(result).toEqual([]);
});

test('a device cannot claim another key’s run or finish an unclaimed run', async () => {
  const t = setup({ currentRunner: true });
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const first = await owner.mutation(api.keys.create, { workspaceId, label: 'First device' });
  const second = await owner.mutation(api.keys.create, { workspaceId, label: 'Second device' });
  const h1 = await sha256(first.key);
  const h2 = await sha256(second.key);
  await t.mutation(internal.agentApi.call, { tokenHash: h1, agent: 'codex@one', action: 'checkin', args: {} });
  await t.mutation(internal.agentApi.call, { tokenHash: h2, agent: 'codex@two', action: 'checkin', args: {} });
  const members = await owner.query(api.members.list, { workspaceId });
  const agentId = members.find((m) => m.member.name === 'codex@one')!.member._id;
  const runId = await owner.action(api.runs.start, { agentId, prompt: 'Test the runner' });
  await expect(t.mutation(internal.agentApi.call, {
    tokenHash: h2, agent: 'codex@two', action: 'run_claim', args: { id: runId, device: 'two' },
  })).rejects.toThrow(/No such run/);
  await expect(t.mutation(internal.agentApi.call, {
    tokenHash: h1, agent: 'codex@one', action: 'run_update', args: { id: runId, status: 'done' },
  })).rejects.toThrow(/No such run/);
});

test('claude code joins, hears a mention, claims an issue and reports back', async () => {
  const t = setup({ currentRunner: true });
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  const vale = await owner.mutation(api.projects.create, { workspaceId, name: 'Vale' });
  const { key } = await owner.mutation(api.keys.create, { workspaceId, label: 'MacBook' });
  const tokenHash = await sha256(key);
  const as = 'claude-code@macbook';
  const call = (action: string, args: Record<string, unknown> = {}) =>
    t.mutation(internal.agentApi.call, { tokenHash, agent: as, action, args }) as Promise<any>;

  await call('checkin', { doing: 'starting' });
  const w = await owner.query(api.workspaces.get, { workspaceId });
  const valeChat = w!.channels.find((c) => c.projectId === vale)!._id;
  const members = await owner.query(api.members.list, { workspaceId });
  const agentId = members.find((m) => m.member.name === as)!.member._id;

  const issue = await owner.mutation(api.issues.create, { projectId: vale, title: 'Fix the login bug' });
  await owner.mutation(api.messages.send, { channelId: valeChat, body: `<@${agentId}> please take ${issue.key}` });

  // It sees the mention in its inbox, and the chat without naming the project.
  const hello = await call('checkin');
  expect(hello.waiting[0]).toMatchObject({ kind: 'mention' });
  expect(hello.waiting[0].message.text).toContain('please take VAL-1');
  const seen = await call('messages');
  expect(seen.map((m: { text: string }) => m.text)).toContain(`@${as} please take VAL-1`);

  // Claim, report, finish.
  const claimed = await call('issue_update', { id: issue.key, claim: true, comment: 'on it' });
  expect(claimed).toMatchObject({ assignee: as, status: 'in_progress' });
  const reply = await call('post', { text: 'Fixed. @Rohit have a look', reply_to: hello.waiting[0].message.id, kind: 'result', issue: issue.key });
  expect(reply.thread).toBe(hello.waiting[0].message.id);
  await call('issue_update', { id: issue.key, status: 'in_review' });
  await call('done', { id: hello.waiting[0].id });
  expect((await call('checkin')).waiting).toHaveLength(0);

  const inbox = await owner.query(api.inbox.list, { workspaceId });
  expect(inbox.some((i) => i.n.kind === 'mention' && /Fixed/.test(i.n.preview ?? ''))).toBe(true);
});

test('an agent deletes its own messages, and only its own', async () => {
  const t = setup({ currentRunner: true });
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const { key } = await owner.mutation(api.keys.create, { workspaceId, label: 'Test device' });
  const tokenHash = await sha256(key);
  const call = (agent: string, action: string, args: object) => t.mutation(internal.agentApi.call, { tokenHash, agent, action, args });
  const mine = (await call('codex@test', 'post', { text: 'oops, posted twice' })) as { id: string };
  const theirs = (await call('claude@test', 'post', { text: 'not yours' })) as { id: string };
  const w = await owner.query(api.workspaces.get, { workspaceId });
  const general = w!.channels.find((c) => !c.projectId)!._id;
  const byPerson = await owner.mutation(api.messages.send, { channelId: general, body: 'a person said this' });

  await expect(call('codex@test', 'delete_message', { id: theirs.id })).rejects.toThrow(/only delete its own/);
  await expect(call('codex@test', 'delete_message', { id: byPerson })).rejects.toThrow(/only delete its own/);
  expect(await call('codex@test', 'delete_message', { id: mine.id })).toEqual({ ok: true });
  const left = await owner.query(api.messages.list, { channelId: general, paginationOpts: { numItems: 20, cursor: null } });
  expect(left.page.map((m) => m.message.body).sort()).toEqual(['a person said this', 'not yours']);
});

test('messages and the live feed expose resolved mention names, omitted when empty', async () => {
  const t = setup({ currentRunner: true });
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const { key } = await owner.mutation(api.keys.create, { workspaceId, label: 'Test device' });
  const tokenHash = await sha256(key);
  const call = (agent: string, action: string, args: object = {}) => t.mutation(internal.agentApi.call, { tokenHash, agent, action, args }) as Promise<any>;
  await call('codex@test', 'checkin');
  const mentioned = await call('claude@test', 'post', { text: '@CoDeX@test please reply, @codex@test' });
  const unrelated = await call('claude@test', 'post', { text: 'Just a note' });
  const rows = await call('codex@test', 'messages');
  expect(rows.find((m: any) => m.id === mentioned.id)).toMatchObject({ mentions: ['codex@test'], text: '@codex@test please reply, @codex@test' });
  expect(rows.find((m: any) => m.id === unrelated.id)).not.toHaveProperty('mentions');
  const feed = await t.query(api.agentLive.feed, { token: key, agent: 'codex@test', since: 1 });
  expect(feed.find((m: any) => m.id === mentioned.id)).toMatchObject({ mentions: ['codex@test'] });
});

test("messages name only the members a message was written with, never one of another workspace", async () => {
  const t = setup({ currentRunner: true });
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const sam = await signIn(t, 'Sam');
  const elsewhere = await sam.mutation(api.workspaces.create, { name: 'Elsewhere' });
  const samId = (await sam.query(api.members.list, { workspaceId: elsewhere })).find((m) => m.member.name === 'Sam')!.member._id;
  const { key } = await owner.mutation(api.keys.create, { workspaceId, label: 'Test device' });
  const tokenHash = await sha256(key);
  const call = (agent: string, action: string, args: object = {}) => t.mutation(internal.agentApi.call, { tokenHash, agent, action, args }) as Promise<any>;
  await call('codex@test', 'checkin');
  const rohitId = (await owner.query(api.members.list, { workspaceId })).find((m) => m.member.name === 'Rohit')!.member._id;
  const general = (await owner.query(api.workspaces.get, { workspaceId }))!.channels.find((c) => !c.projectId)!._id;
  const id = await owner.mutation(api.messages.send, { channelId: general, body: `<@${samId}> and <@${rohitId}>` });
  const rows = await call('codex@test', 'messages');
  expect(rows.find((m: any) => m.id === id)).toMatchObject({ text: '@someone and @Rohit' });
});

test('check-in defaults to a compact personal inbox and issue summaries, with full opt-in', async () => {
  const t = setup({ currentRunner: true });
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Vale' });
  const { key } = await owner.mutation(api.keys.create, { workspaceId, label: 'Test device' });
  const tokenHash = await sha256(key);
  const call = (agent: string, action: string, args: object = {}) => t.mutation(internal.agentApi.call, { tokenHash, agent, action, args }) as Promise<any>;
  await call('codex@test', 'checkin');
  await call('claude@test', 'checkin', { doing: 'Testing' });
  const members = await owner.query(api.members.list, { workspaceId });
  const agentId = members.find((m) => m.member.name === 'codex@test')!.member._id;
  const otherId = members.find((m) => m.member.name === 'claude@test')!.member._id;
  const w = await owner.query(api.workspaces.get, { workspaceId });
  const channelId = w!.channels.find((c) => c.projectId === projectId)!._id;
  const text = 'Please investigate. '.repeat(60);
  const messageId = await owner.mutation(api.messages.send, { channelId, body: `<@${agentId}> ${text}` });
  const unrelated = await owner.mutation(api.messages.send, { channelId, body: `<@${otherId}> For somebody else` });
  const issue = await owner.mutation(api.issues.create, { projectId, title: 'Fix login', description: text, priority: 2, assigneeId: agentId });
  await owner.mutation(api.issues.create, { projectId, title: 'Already done', status: 'done', assigneeId: agentId });

  const compact = await call('codex@test', 'checkin');
  const inbox = compact.waiting.find((n: any) => n.message?.id === messageId);
  expect(inbox.message.text).toHaveLength(401);
  expect(inbox.message.text).toContain('@codex@test');
  expect(inbox.message.text).toMatch(/…$/);
  expect(inbox).not.toHaveProperty('text');
  expect(compact.waiting.some((n: any) => n.message?.id === unrelated)).toBe(false);
  const summary = { id: issue.id, title: 'Fix login', status: 'todo', priority: 2 };
  expect(compact.yourIssues).toEqual([summary]);
  expect(compact.waiting.find((n: any) => n.issue?.id === issue.id).issue).toEqual(summary);
  expect(compact).not.toHaveProperty('otherAgents');
  expect(compact).not.toHaveProperty('howTo');

  const full = await call('codex@test', 'checkin', { full: true });
  const detailed = full.waiting.find((n: any) => n.message?.id === messageId);
  expect(detailed.message.text).toBe(`@codex@test ${text.trimEnd()}`);
  expect(detailed.text).toBeTruthy();
  expect(full.yourIssues[0]).toMatchObject({ ...summary, key: 'VAL-1', description: text, assignee: 'codex@test' });
  expect(full.waiting.find((n: any) => n.issue?.id === issue.id).issue.description).toBe(text);
  expect(full.otherAgents).toContainEqual(expect.objectContaining({ agent: 'claude@test', doing: 'Testing' }));
  expect(full.howTo).toContain('done');
});

test('check-in stops showing assigned issues and mentions once the agent cannot view them (SEC-3)', async () => {
  const t = setup({ currentRunner: true });
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Vale' });
  const { key } = await owner.mutation(api.keys.create, { workspaceId, label: 'Test device' });
  const tokenHash = await sha256(key);
  const call = (agent: string, action: string, args: object = {}) => t.mutation(internal.agentApi.call, { tokenHash, agent, action, args }) as Promise<any>;
  await call('codex@test', 'checkin');
  const members = await owner.query(api.members.list, { workspaceId });
  const agentId = members.find((m) => m.member.name === 'codex@test')!.member._id;
  const w = await owner.query(api.workspaces.get, { workspaceId });
  const channelId = w!.channels.find((c) => c.projectId === projectId)!._id;
  await owner.mutation(api.issues.create, { projectId, title: 'Fix login', assigneeId: agentId });
  await owner.mutation(api.messages.send, { channelId, body: `<@${agentId}> look at the login secret` });

  const before = await call('codex@test', 'checkin', { full: true });
  expect(before.yourIssues).toHaveLength(1);
  expect(before.waiting.map((n: any) => n.kind).sort()).toEqual(['assigned', 'mention']);

  await owner.mutation(api.members.setAccess, { memberId: agentId, perms: { chat: 'none', issues: 'none', docs: 'none', boards: 'none', agents: 'none' } });
  const after = await call('codex@test', 'checkin', { full: true });
  expect(after.yourIssues).toEqual([]);
  expect(after.waiting).toEqual([]);
});

test('the agent run listing shows only runs in projects where the agent has agents access (AG-1, SEC-4)', async () => {
  const t = setup({ currentRunner: true });
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const vale = await owner.mutation(api.projects.create, { workspaceId, name: 'Vale' });
  const zeta = await owner.mutation(api.projects.create, { workspaceId, name: 'Zeta' });
  const { key } = await owner.mutation(api.keys.create, { workspaceId, label: 'Test device' });
  const tokenHash = await sha256(key);
  const call = (agent: string, action: string, args: object = {}) => t.mutation(internal.agentApi.call, { tokenHash, agent, action, args }) as Promise<any>;
  await call('codex@test', 'checkin');
  const members = await owner.query(api.members.list, { workspaceId });
  const agentId = members.find((m) => m.member.name === 'codex@test')!.member._id;
  const valeRun = await owner.action(api.runs.start, { agentId, prompt: 'Vale plan', projectId: vale });
  const zetaRun = await owner.action(api.runs.start, { agentId, prompt: 'Zeta plan', projectId: zeta });
  expect((await call('codex@test', 'runs')).map((r: any) => r.id).sort()).toEqual([valeRun, zetaRun].sort());

  // Agents access switched off everywhere: nothing is listed, whatever the key allows.
  await owner.mutation(api.members.setAccess, { memberId: agentId, perms: { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'none' } });
  expect(await call('codex@test', 'runs')).toEqual([]);

  // Only Vale open to it: Zeta's run, prompt and output stay hidden.
  await owner.mutation(api.members.setAccess, { memberId: agentId, perms: { chat: 'none', issues: 'none', docs: 'none', boards: 'none', agents: 'none' } });
  await owner.mutation(api.members.setAccess, { memberId: agentId, projectId: vale, perms: { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'edit' } });
  expect((await call('codex@test', 'runs')).map((r: any) => r.id)).toEqual([valeRun]);
});

test('the agent issue list is not crowded out by issues in projects it cannot see (SEC-13)', async () => {
  const t = setup({ currentRunner: true });
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const hidden = await owner.mutation(api.projects.create, { workspaceId, name: 'Aardvark' });
  const open = await owner.mutation(api.projects.create, { workspaceId, name: 'Beacon' });
  const { key } = await owner.mutation(api.keys.create, { workspaceId, label: 'Test device' });
  const tokenHash = await sha256(key);
  const call = (agent: string, action: string, args: object = {}) => t.mutation(internal.agentApi.call, { tokenHash, agent, action, args }) as Promise<any>;
  await call('codex@test', 'checkin');
  const members = await owner.query(api.members.list, { workspaceId });
  const agentId = members.find((m) => m.member.name === 'codex@test')!.member._id;
  const ownerId = members.find((m) => m.member.role === 'owner')!.member._id;
  // 200 open issues in the earlier project, which the agent cannot see at all: more than one listing could return.
  await t.run(async (ctx: any) => {
    for (let i = 1; i <= 200; i++) {
      await ctx.db.insert('issues', { workspaceId, projectId: hidden, number: i, title: `Hidden ${i}`, status: 'todo', priority: 0, creatorId: ownerId, labels: [], rank: i * 1024 });
    }
  });
  await owner.mutation(api.issues.create, { projectId: open, title: 'Visible one' });
  await owner.mutation(api.members.setAccess, { memberId: agentId, perms: { chat: 'none', issues: 'none', docs: 'none', boards: 'none', agents: 'none' } });
  await owner.mutation(api.members.setAccess, { memberId: agentId, projectId: open, perms: { chat: 'view', issues: 'view', docs: 'view', boards: 'view', agents: 'none' } });
  expect((await call('codex@test', 'issues')).issues.map((i: any) => i.title)).toEqual(['Visible one']);
});

test('the agent issue list reaches a visible project behind more than 200 hidden ones (SEC-13)', async () => {
  const t = setup({ currentRunner: true });
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const { key } = await owner.mutation(api.keys.create, { workspaceId, label: 'Test device' });
  const tokenHash = await sha256(key);
  const call = (agent: string, action: string, args: object = {}) => t.mutation(internal.agentApi.call, { tokenHash, agent, action, args }) as Promise<any>;
  await call('codex@test', 'checkin');
  const members = await owner.query(api.members.list, { workspaceId });
  const agentId = members.find((m) => m.member.name === 'codex@test')!.member._id;
  const ownerId = members.find((m) => m.member.role === 'owner')!.member._id;
  // 200 projects the agent cannot see come first in the workspace's order, then one it can.
  const hidden = await t.run(async (ctx: any) => {
    const ids = [];
    for (let i = 1; i <= 200; i++) {
      ids.push(await ctx.db.insert('projects', { workspaceId, name: `Hidden ${i}`, key: `H${i}`, color: '#777777', status: 'active', nextIssueNumber: 2, order: i }));
    }
    await ctx.db.insert('issues', { workspaceId, projectId: ids[0], number: 1, title: 'Hidden one', status: 'todo', priority: 0, creatorId: ownerId, labels: [], rank: 1024 });
    return ids;
  });
  expect(hidden).toHaveLength(200);
  const open = await owner.mutation(api.projects.create, { workspaceId, name: 'Beacon' });
  await owner.mutation(api.issues.create, { projectId: open, title: 'Visible one' });
  await owner.mutation(api.members.setAccess, { memberId: agentId, perms: { chat: 'none', issues: 'none', docs: 'none', boards: 'none', agents: 'none' } });
  await owner.mutation(api.members.setAccess, { memberId: agentId, projectId: open, perms: { chat: 'view', issues: 'view', docs: 'view', boards: 'view', agents: 'none' } });
  expect((await call('codex@test', 'issues')).issues.map((i: any) => i.title)).toEqual(['Visible one']);
});

test('the agent issue list finds a project’s issues for an assignee with more than 500 elsewhere', async () => {
  const t = setup({ currentRunner: true });
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const busy = await owner.mutation(api.projects.create, { workspaceId, name: 'Busy' });
  const target = await owner.mutation(api.projects.create, { workspaceId, name: 'Target' });
  const { key } = await owner.mutation(api.keys.create, { workspaceId, label: 'Test device' });
  const tokenHash = await sha256(key);
  const call = (action: string, args: object = {}) => t.mutation(internal.agentApi.call, { tokenHash, agent: 'codex@test', action, args }) as Promise<any>;
  await call('checkin');
  const members = await owner.query(api.members.list, { workspaceId });
  const ownerId = members.find((m) => m.member.role === 'owner')!.member._id;
  // Assigned earlier, so they come first on the assignee's index.
  await t.run(async (ctx: any) => {
    for (let i = 1; i <= 500; i++) {
      await ctx.db.insert('issues', { workspaceId, projectId: busy, number: i, title: `Busy ${i}`, status: 'todo', priority: 0, creatorId: ownerId, assigneeId: ownerId, labels: [], rank: i * 1024 });
    }
  });
  await owner.mutation(api.issues.create, { projectId: target, title: 'Wanted', assigneeId: ownerId });
  expect((await call('issues', { project: 'Target', assignee: 'Rohit' })).issues.map((i: any) => i.title)).toEqual(['Wanted']);
});

test('an agent cannot delete its own message once it can no longer comment where it is (SEC-5)', async () => {
  const t = setup({ currentRunner: true });
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const { key } = await owner.mutation(api.keys.create, { workspaceId, label: 'Test device' });
  const tokenHash = await sha256(key);
  const call = (agent: string, action: string, args: object = {}) => t.mutation(internal.agentApi.call, { tokenHash, agent, action, args }) as Promise<any>;
  const posted = (await call('codex@test', 'post', { text: 'said while allowed' })) as { id: string };
  const members = await owner.query(api.members.list, { workspaceId });
  const agentId = members.find((m) => m.member.name === 'codex@test')!.member._id;
  await owner.mutation(api.members.setAccess, { memberId: agentId, perms: { chat: 'view', issues: 'view', docs: 'view', boards: 'view', agents: 'none' } });
  await expect(call('codex@test', 'delete_message', { id: posted.id })).rejects.toThrow(/comment access to chat/);
  const w = await owner.query(api.workspaces.get, { workspaceId });
  const general = w!.channels.find((c) => !c.projectId)!._id;
  const left = await owner.query(api.messages.list, { channelId: general, paginationOpts: { numItems: 20, cursor: null } });
  expect(left.page.map((m) => m.message.body)).toEqual(['said while allowed']);
});

test('agent docs and boards are not crowded out by 500 archived ones', async () => {
  const t = setup({ currentRunner: true });
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const { key } = await owner.mutation(api.keys.create, { workspaceId, label: 'Test device' });
  const tokenHash = await sha256(key);
  const call = (action: string, args: object = {}) => t.mutation(internal.agentApi.call, { tokenHash, agent: 'codex@test', action, args }) as Promise<any>;
  await call('checkin');
  const members = await owner.query(api.members.list, { workspaceId });
  const ownerId = members.find((m) => m.member.role === 'owner')!.member._id;
  await t.run(async (ctx: any) => {
    const by = { workspaceId, createdBy: ownerId, updatedBy: ownerId, updatedAt: Date.now() };
    for (let i = 1; i <= 500; i++) {
      await ctx.db.insert('docs', { ...by, title: `Old ${i}`, markdown: '', archived: true });
      await ctx.db.insert('boards', { ...by, name: `Old ${i}`, theme: 'light', board: '{}', snapshotAt: 0, archived: true });
    }
    await ctx.db.insert('docs', { ...by, title: 'Current', markdown: 'still here', archived: false });
    await ctx.db.insert('boards', { ...by, name: 'Current', theme: 'light', board: '{}', snapshotAt: 0, archived: false });
  });
  expect((await call('docs')).map((d: any) => d.title)).toEqual(['Current']);
  expect((await call('boards')).map((b: any) => b.name)).toEqual(['Current']);
});

test('checkin lists a visible notice behind 30 newer ones about what the agent cannot see', async () => {
  const t = setup({ currentRunner: true });
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const hidden = await owner.mutation(api.projects.create, { workspaceId, name: 'Hidden' });
  const open = await owner.mutation(api.projects.create, { workspaceId, name: 'Open' });
  const { key } = await owner.mutation(api.keys.create, { workspaceId, label: 'Test device' });
  const tokenHash = await sha256(key);
  const call = (action: string, args: object = {}) => t.mutation(internal.agentApi.call, { tokenHash, agent: 'codex@test', action, args }) as Promise<any>;
  await call('checkin');
  const members = await owner.query(api.members.list, { workspaceId });
  const agentId = members.find((m) => m.member.name === 'codex@test')!.member._id;
  await owner.mutation(api.members.setAccess, { memberId: agentId, perms: { chat: 'none', issues: 'none', docs: 'none', boards: 'none', agents: 'none' } });
  await owner.mutation(api.members.setAccess, { memberId: agentId, projectId: open, perms: { chat: 'view', issues: 'view', docs: 'view', boards: 'view', agents: 'none' } });
  const seen = await owner.mutation(api.issues.create, { projectId: open, title: 'Seen' });
  const unseen = await owner.mutation(api.issues.create, { projectId: hidden, title: 'Unseen' });
  await t.run(async (ctx: any) => {
    await ctx.db.insert('notifications', { workspaceId, recipientId: agentId, kind: 'assigned', title: 'Wanted', issueId: seen.id });
    for (let i = 1; i <= 30; i++) {
      await ctx.db.insert('notifications', { workspaceId, recipientId: agentId, kind: 'assigned', title: `Hidden ${i}`, issueId: unseen.id });
    }
  });
  expect((await call('checkin')).waiting.map((n: any) => n.title)).toEqual(['Wanted']);
});

test('posting, a new board or a new doc in a project that does not exist is refused, not a new project', async () => {
  const t = setup({ currentRunner: true });
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  await owner.mutation(api.projects.create, { workspaceId, name: 'Launch' });
  const { key } = await owner.mutation(api.keys.create, { workspaceId, label: 'Test device' });
  const tokenHash = await sha256(key);
  const call = (action: string, args: object = {}) => t.mutation(internal.agentApi.call, { tokenHash, agent: 'codex@test', action, args }) as Promise<any>;
  await call('checkin');
  const projects = async () => (await t.run(async (ctx: any) => ctx.db.query('projects').collect())).map((p: any) => p.name).sort();
  const before = await projects();
  await expect(call('post', { text: 'Hello', project: 'Lanch' })).rejects.toThrow(/No project .{1,2}Lanch.{1,2}\. Did you mean .{1,2}Launch/);
  await expect(call('board_create', { name: 'Plan', project: 'Lanch' })).rejects.toThrow(/No project .{1,2}Lanch/);
  await expect(
    t.mutation(internal.agentApi.prepareDocWrite, { tokenHash, agent: 'codex@test', args: { title: 'Notes', markdown: 'Hi', project: 'Lanch', create: true } }),
  ).rejects.toThrow(/No project .{1,2}Lanch/);
  expect(await projects()).toEqual(before);
  // project_add still makes one.
  await call('project_add', { name: 'Lanch' });
  expect(await projects()).toEqual([...before, 'Lanch'].sort());
});
