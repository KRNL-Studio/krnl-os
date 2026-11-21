// KOB-14: while an agent holds a claim, only it or a person changes the issue's status or assignee, and the claim lapses.
import { afterEach, expect, test, vi } from 'vitest';
import { api } from './_generated/api';
import { setup, signIn } from '../tests/setup';

const A = '7f3a91c2-0d4e-4b6a-9c1f-2e5d8a7b6c40';
const B = 'c0d4e5f6-1a2b-4c3d-8e9f-0a1b2c3d4e5f';
const MINUTE = 60_000;

afterEach(() => vi.useRealTimers());

async function world() {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2030-03-01T09:00:00Z'));
  const t = setup({ currentRunner: true });
  const owner = await signIn(t, 'Rohit');
  const ws = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  const project = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Claims' });
  const { key } = await owner.mutation(api.keys.create, { workspaceId: ws, label: 'ROG' });
  // An agent on the device, from one of its sessions when `session` is given. Refusals throw their message.
  const as =
    (agent: string, session?: string) =>
    async (action: string, args: Record<string, unknown> = {}) => {
      const r = await t.fetch('/api/agent', {
        method: 'POST',
        headers: { 'authorization': `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ agent, action, args, ...(session ? { session: { cli: 'claude', id: session } } : {}) }),
      });
      const out = (await r.json()) as { result?: any; error?: { code: string; message: string } };
      if (out.error) throw new Error(`${out.error.code}: ${out.error.message}`);
      return out.result;
    };
  const claude = as('claude-code@rog', A);
  const codex = as('codex@rog');
  // Filed by a person, so it is past Triage and either agent may claim it (KOB-126).
  const made = await owner.mutation(api.issues.create, { projectId: project, title: 'Make the importer idempotent' });
  const id = made.key;
  const issueId = made.id;
  const read = () => owner.query(api.issues.get, { issueId });
  const later = (minutes: number) => vi.setSystemTime(Date.now() + minutes * MINUTE);
  return { t, owner, ws, as, claude, codex, id, issueId, read, later };
}

test('two agents contend for one issue: the loser cannot claim it, move it, take it or close it', async () => {
  const w = await world();
  const claimed = await w.claude('issue_update', { id: w.id, claim: true });
  expect(claimed).toMatchObject({
    status: 'in_progress',
    assignee: 'claude-code@rog',
    claim: { by: 'claude-code@rog', session: '7f3a', lapsed: false },
  });

  const lapse = new Date(Date.now() + 30 * MINUTE).toISOString();
  const refused = new RegExp(
    `conflict: claude-code@rog \\(session 7f3a\\) holds this issue\\. Until the claim lapses at ${lapse.replace(/[.]/g, '\\.')}`,
  );
  await expect(w.codex('issue_update', { id: w.id, claim: true })).rejects.toThrow(refused);
  await expect(w.codex('issue_update', { id: w.id, status: 'done' })).rejects.toThrow(refused);
  await expect(w.codex('issue_update', { id: w.id, status: 'todo' })).rejects.toThrow(refused);
  await expect(w.codex('issue_update', { id: w.id, assignee: 'codex@rog' })).rejects.toThrow(refused);
  await expect(w.codex('issue_update', { id: w.id, assignee: null })).rejects.toThrow(refused);
  // A refused call changes nothing, not even the parts that were allowed.
  await expect(w.codex('issue_update', { id: w.id, priority: 1, status: 'done' })).rejects.toThrow(refused);

  const { issue, claim } = (await w.read())!;
  expect(issue).toMatchObject({ status: 'in_progress', priority: 0 });
  expect(claim).toEqual({ by: 'claude-code@rog', session: '7f3a', lapsesAt: Date.parse(lapse) });
  // Everything else stays open to it: a comment, the priority.
  await w.codex('issue_update', { id: w.id, priority: 2, comment: 'I can review this once the PR is up.' });
  expect((await w.read())!.issue.priority).toBe(2);
});

test('another session of the same agent is held off too, and the holder can move its own issue', async () => {
  const w = await world();
  await w.claude('issue_update', { id: w.id, claim: true });
  const other = w.as('claude-code@rog', B);
  await expect(other('issue_update', { id: w.id, claim: true })).rejects.toThrow(/Your session 7f3a holds this issue/);
  await expect(other('issue_update', { id: w.id, status: 'in_review' })).rejects.toThrow(
    /Your session 7f3a holds this issue/,
  );

  await w.claude('issue_update', { id: w.id, status: 'in_review' });
  // Review keeps the claim.
  expect((await w.read())!).toMatchObject({ issue: { status: 'in_review' }, claim: { by: 'claude-code@rog' } });
  await w.claude('issue_update', { id: w.id, status: 'done' });
  // Finishing it ends the claim.
  const done = (await w.read())!;
  expect(done.issue.status).toBe('done');
  expect(done.claim).toBeUndefined();
  expect(done.issue.claim).toBeUndefined();
});

test('a person always can, and giving the issue to someone else ends the claim', async () => {
  const w = await world();
  await w.claude('issue_update', { id: w.id, claim: true });
  await w.owner.mutation(api.issues.update, { issueId: w.issueId, status: 'todo' });
  // Back in Todo, nobody is working on it.
  expect((await w.read())!.claim).toBeUndefined();

  await w.claude('issue_update', { id: w.id, claim: true });
  const members = await w.owner.query(api.members.list, { workspaceId: w.ws });
  const rohit = members.find((m) => m.member.name === 'Rohit')!.member._id;
  await w.owner.mutation(api.issues.update, { issueId: w.issueId, assigneeId: rohit });
  const now = (await w.read())!;
  expect(now.assignee?.name).toBe('Rohit');
  expect(now.issue.status).toBe('in_progress');
  expect(now.claim).toBeUndefined();
});

test('a claim lapses 30 minutes after its holder was last heard from, and every call keeps it alive', async () => {
  const w = await world();
  await w.claude('issue_update', { id: w.id, claim: true });
  w.later(20);
  // Any call from the holding session is a heartbeat.
  await w.claude('checkin', { doing: 'still on it' });
  w.later(29);
  await expect(w.codex('issue_update', { id: w.id, status: 'done' })).rejects.toThrow(
    /claude-code@rog \(session 7f3a\) holds this issue/,
  );

  w.later(2);
  // 31 minutes of silence: the page says the claim lapsed, and the agent API says so too.
  const lapsed = (await w.read())!;
  expect(lapsed.claim!.lapsesAt).toBeLessThanOrEqual(Date.now());
  expect(await w.codex('issue', { id: w.id })).toMatchObject({ claim: { by: 'claude-code@rog', lapsed: true } });

  const taken = await w.codex('issue_update', { id: w.id, claim: true });
  expect(taken).toMatchObject({
    assignee: 'codex@rog',
    status: 'in_progress',
    claim: { by: 'codex@rog', lapsed: false },
  });
  // codex sent no session, so the claim is its agent's; claude is the one held off now.
  await expect(w.claude('issue_update', { id: w.id, status: 'todo' })).rejects.toThrow(/codex@rog holds this issue/);
});

test('posting a result for the issue releases its claim', async () => {
  const w = await world();
  await w.claude('issue_update', { id: w.id, claim: true });
  await w.as('claude-code@rog', B)('post', { text: 'Other work is done.', kind: 'result', issue: w.id });
  expect((await w.read())!.claim).toMatchObject({ session: '7f3a' });
  await w.claude('post', { text: 'Importer is idempotent now. PR #12.', kind: 'result', issue: w.id });
  expect((await w.read())!.claim).toBeUndefined();
  await w.codex('issue_update', { id: w.id, status: 'in_review' });
  expect((await w.read())!.issue.status).toBe('in_review');
});

test('claiming a done or canceled issue needs reopen: true', async () => {
  const w = await world();
  await w.owner.mutation(api.issues.update, { issueId: w.issueId, status: 'done' });
  await expect(w.codex('issue_update', { id: w.id, claim: true })).rejects.toThrow(
    /This issue is done\. Pass reopen: true to claim it/,
  );
  expect((await w.read())!.issue.status).toBe('done');
  await w.owner.mutation(api.issues.update, { issueId: w.issueId, status: 'canceled' });
  await expect(w.codex('issue_update', { id: w.id, claim: true })).rejects.toThrow(
    /This issue is canceled\. Pass reopen: true/,
  );

  expect(await w.codex('issue_update', { id: w.id, claim: true, reopen: true })).toMatchObject({
    status: 'in_progress',
    assignee: 'codex@rog',
  });
});

// KOB-129: KOB-15 stayed claimed for 32 hours, because a claim made with no session lived on the agent's heartbeat,
// which any of its sessions kept fresh.
test('a claim made with no session lapses 30 minutes after the agent last called that way; its sessions do not keep it', async () => {
  const w = await world();
  await w.codex('issue_update', { id: w.id, claim: true });
  const codexSession = w.as('codex@rog', B);
  w.later(20);
  // A call that names no session is the holder: it keeps the claim alive.
  await w.codex('checkin');
  for (let i = 0; i < 4; i++) {
    w.later(10);
    // Another session of codex, busy on something else, is not the holder.
    await codexSession('checkin', { doing: 'something else' });
  }
  // 40 minutes since codex last called with no session.
  expect((await w.read())!.claim!.lapsesAt).toBeLessThanOrEqual(Date.now());
  expect(await w.claude('issue_update', { id: w.id, claim: true })).toMatchObject({ claim: { by: 'claude-code@rog' } });
});

test('a claim made before KOB-129 lapses 30 minutes after it was made, however busy the agent is', async () => {
  const w = await world();
  await w.codex('issue_update', { id: w.id, claim: true });
  // As such a claim was left: the agent's status has no record of calls made with no session.
  await w.t.run(async (ctx: any) => {
    for (const row of await ctx.db.query('agentStatus').collect())
      await ctx.db.patch('agentStatus', row._id, { aloneAt: undefined });
  });
  const codexSession = w.as('codex@rog', B);
  w.later(20);
  await codexSession('checkin');
  w.later(11);
  await codexSession('checkin');
  expect((await w.read())!.claim!.lapsesAt).toBeLessThanOrEqual(Date.now());
  await w.claude('issue_update', { id: w.id, claim: true });
});

test('a claim made by a run lasts while its runner reports on it, and lapses when the run ends', async () => {
  const w = await world();
  const runner = w.as('claude-code@rog');
  await runner('runner_poll', { device: 'rog', agents: ['claude-code@rog', 'codex@rog'], sealed: true, levels: true });
  const members = await w.owner.query(api.members.list, { workspaceId: w.ws });
  const codexId = members.find((m) => m.member.name === 'codex@rog')!.member._id;
  const runId = await w.owner.action(api.runs.start, { agentId: codexId, prompt: 'Make the importer idempotent' });
  const { token } = await runner('run_claim', { id: runId, device: 'rog', runner: 'r1', hold: true, levels: true });
  const asRun = async (action: string, args: Record<string, unknown>) => {
    const r = await w.t.fetch('/api/agent', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ action, args }),
    });
    const out = (await r.json()) as { result?: any; error?: { message: string } };
    if (out.error) throw new Error(out.error.message);
    return out.result;
  };
  await asRun('issue_update', { id: w.id, claim: true });
  expect((await w.t.run(async (ctx: any) => ctx.db.get('issues', w.issueId))).claim).toMatchObject({ runId });

  const session = w.as('codex@rog', B);
  await expect(session('issue_update', { id: w.id, claim: true })).rejects.toThrow(/codex@rog holds this issue/);
  await expect(w.codex('issue_update', { id: w.id, status: 'done' })).rejects.toThrow(/codex@rog holds this issue/);
  await asRun('issue_update', { id: w.id, status: 'in_review' });
  expect((await w.read())!.issue.status).toBe('in_review');

  // The runner's word about the run keeps the claim; the agent's own calls elsewhere do not.
  w.later(25);
  await runner('run_update', { id: runId, status: 'running', tail: 'working' });
  w.later(25);
  await expect(w.claude('issue_update', { id: w.id, claim: true })).rejects.toThrow(/codex@rog holds this issue/);

  await runner('run_update', { id: runId, status: 'done', exit: 0 });
  expect((await w.read())!.claim!.lapsesAt).toBeLessThanOrEqual(Date.now());
  await w.claude('issue_update', { id: w.id, claim: true });
});

test('a cross-project move cannot drop another session’s live claim', async () => {
  const w = await world();
  await w.claude('issue_update', { id: w.id, claim: true });
  await w.codex('checkin');
  const members = await w.owner.query(api.members.list, { workspaceId: w.ws });
  const mover = members.find(({ member }) => member.name === 'codex@rog')!.member._id;
  const owner = members.find(({ member }) => member.role === 'owner')!.member._id;
  const projectId = await w.owner.mutation(api.projects.create, { workspaceId: w.ws, name: 'Destination' });
  const folderId = await w.owner.mutation(api.folders.create, { projectId, name: 'Team' });
  await w.owner.mutation(api.folders.setAccess, { folderId, members: [owner, mover] });

  expect(await w.codex('issue_move', { ids: [w.id], project: 'Destination', folder: 'Team' })).toEqual({
    moved: [],
    skipped: [{ issue: w.id, reason: expect.stringContaining('holds this issue') }],
  });
  expect((await w.read())!.claim).toMatchObject({ by: 'claude-code@rog' });
  expect((await w.owner.mutation(api.issueBulk.move, { issueIds: [w.issueId], projectId, folderId })).moved).toHaveLength(1);
  expect((await w.read())!.issue).toMatchObject({ projectId, folderId });
  expect((await w.read())!.issue.assigneeId).toBeUndefined();
  expect((await w.read())!.claim).toBeUndefined();
});
