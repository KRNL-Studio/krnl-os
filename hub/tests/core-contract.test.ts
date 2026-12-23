import { createHash } from 'node:crypto';
import type { FunctionReturnType } from 'convex/server';
import { expect, expectTypeOf, test } from 'vitest';
import { api, type Doc, type Id, type PermissionGroup } from '../shared/api';
import { freshColour, PROJECT_COLOURS } from '../src/shell/projectColour';
import { setup, signIn } from './setup';

test('projects share the picker palette and its tie order within each workspace', async () => {
  const owner = await signIn(setup(), 'Owner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Studio' });
  const taken = [PROJECT_COLOURS[0].toUpperCase()];
  await owner.mutation(api.projects.create, { workspaceId, name: 'Chosen', color: taken[0] });
  for (let i = 0; i <= PROJECT_COLOURS.length; i++) {
    await owner.mutation(api.projects.create, { workspaceId, name: `Launch ${i}` });
    taken.push(freshColour(taken));
  }
  const studio = await owner.query(api.workspaces.get, { workspaceId });
  expect(studio?.projects.map(({ project }) => project.color)).toEqual(taken);
  const other = await owner.mutation(api.workspaces.create, { name: 'Other' });
  await owner.mutation(api.projects.create, { workspaceId: other, name: 'Launch' });
  expect((await owner.query(api.workspaces.get, { workspaceId: other }))?.projects[0].project.color).toBe(PROJECT_COLOURS[0]);
});

// This file is also compiled by tsc. Exercise the same references and arguments that the UI uses.
test('the core returns file metadata for both chat calls and for a comment on an issue', async () => {
  const t = setup();
  const owner = await signIn(t, 'Owner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Studio' });
  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Launch' });
  const channelId = await owner.mutation(api.channels.create, { workspaceId, projectId, name: 'chat' });
  const { id: issueId } = await owner.mutation(api.issues.create, { projectId, title: 'Plan' });

  async function upload(name: string, target: { channelId: Id<'channels'> } | { issueId: Id<'issues'> }) {
    const contentType = 'text/plain';
    const size = Buffer.byteLength(name);
    const sha256 = createHash('sha256').update(name).digest('hex');
    const start = await t.fetch('/api/attachments/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...target, name, size, contentType, sha256 }),
    });
    expect(start.ok).toBe(true);
    const { uploadId, uploadKey } = (await start.json()) as { uploadId: string; uploadKey: string };
    const headers = { 'x-atlas-upload-key': uploadKey };
    const root = '/api/attachments/' + encodeURIComponent(uploadId);
    const chunk = await t.fetch(root + '/chunk/0', {
      method: 'PUT',
      headers: { ...headers, 'content-type': 'application/octet-stream' },
      body: name,
    });
    expect(chunk.ok).toBe(true);
    const finish = await t.fetch(root + '/finish', { method: 'POST', headers });
    expect(finish.ok).toBe(true);
    const { storageId } = (await finish.json()) as { storageId: Id<'_storage'> };
    return { arg: { name, storageId }, metadata: { name, storageId, size, contentType } };
  }

  const first = await upload('one.txt', { channelId });
  const second = await upload('two.txt', { channelId });
  const third = await upload('three.txt', { issueId });
  const id = await owner.mutation(api.messages.send, { channelId, body: '', files: [first.arg] });
  const delivered = await owner.mutation(api.messages.deliver, { channelId, body: '', files: [second.arg] });
  const { page } = await owner.query(api.messages.list, { channelId, paginationOpts: { cursor: null, numItems: 10 } });
  expect(page.find(({ message }) => message._id === id)?.message.files).toEqual([first.metadata]);
  expect(page.find(({ message }) => message._id === delivered.id)?.message.files).toEqual([second.metadata]);
  await owner.mutation(api.issues.comment, { issueId, body: '', files: [third.arg] });
  const files = await owner.query(api.attachments.issueFiles, { issueId });
  expect(files).toHaveLength(1);
  expect(files[0]).toMatchObject({ ...third.metadata, activityId: expect.any(String), createdBy: expect.any(String) });
});

test('the core recognises a shared host change and refuses it on a local workspace', async () => {
  const t = setup();
  const owner = await signIn(t, 'Owner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Studio' });
  const key = await owner.mutation(api.keys.create, { workspaceId, label: 'Runner' });
  const result = await t.fetch('/api/agent', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + key.key, 'content-type': 'application/json' },
    body: JSON.stringify({ agent: 'runner@desk', action: 'checkin', args: {} }),
  });
  expect(result.ok).toBe(true);
  const members = await owner.query(api.members.list, { workspaceId });
  const hostId = members.find(({ member }) => member.name === 'runner@desk')!.member._id;
  const memberId = await owner.mutation(api.agents.createAgent, { workspaceId, name: 'writer', hostId });
  await owner.mutation(api.agents.updateAgent, { memberId, instructions: 'Draft notes' });
  const changed = await owner.query(api.members.list, { workspaceId });
  expect(changed.find(({ member }) => member._id === memberId)?.member.agent?.instructions).toBe('Draft notes');
  await expect(
    owner.mutation(api.agents.updateAgent, {
      memberId,
      hostId,
      authority: { requestId: '0123456789abcdef0123456789abcdef', expectedHostId: hostId },
    }),
  ).rejects.toThrow('Authority arguments require a shared workspace');
});

test('appearance round trips through the core and a private theme stays with its author', async () => {
  const { mixed } = await import('../src/theme/builtins');
  const t = setup();
  const owner = await signIn(t, 'Owner');
  const other = await signIn(t, 'Other');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Studio' });
  const custom = { ...mixed, id: 'studio' };
  const personal = { themeId: custom.id, mode: 'mixed', density: 'compact', custom } as const;
  const workspace = { themeId: 'dark', mode: 'dark', density: 'comfortable' } as const;
  await owner.mutation(api.appearance.setPersonal, { value: personal });
  await owner.mutation(api.appearance.setWorkspace, { workspaceId, value: workspace });
  expect(await owner.query(api.appearance.get, { workspaceId })).toEqual({ personal, workspace, canSave: true });
  expect(await other.query(api.appearance.get, { workspaceId })).toBeNull();
  await owner.mutation(api.appearance.save, { value: custom });
  expect(await owner.query(api.appearance.list, {})).toEqual([custom]);
  expect(await other.query(api.appearance.list, {})).toEqual([]);
  await owner.mutation(api.appearance.remove, { themeId: custom.id });
  expect(await owner.query(api.appearance.list, {})).toEqual([]);
});

test('an imported file can lack a size or an issue attachment author', async () => {
  const t = setup();
  const owner = await signIn(t, 'Owner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Studio' });
  const { me } = (await owner.query(api.workspaces.get, { workspaceId }))!;
  const docId = await owner.mutation(api.docs.create, { workspaceId, title: 'Notes' });
  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Launch' });
  const { id: issueId } = await owner.mutation(api.issues.create, { projectId, title: 'Plan' });
  await t.finishAllScheduledFunctions();
  const fields = { workspaceId, owner: me._id, contentType: 'text/plain' };
  const [docFile, issueFile] = await t.seed([
    { table: '_storage', fields: { ...fields, path: 'notes.txt' } },
    { table: '_storage', fields: { ...fields, path: 'plan.txt' } },
  ]);
  const storageId = docFile as Id<'_storage'>;
  type Attachment = Extract<Doc<'issueMedia'>, { role: 'attachment' }>;
  type Screenshot = Exclude<Doc<'issueMedia'>, Attachment>;
  expectTypeOf<Attachment['activityId']>().toEqualTypeOf<Id<'issueActivity'> | undefined>();
  expectTypeOf<Screenshot['size']>().toEqualTypeOf<number>();
  const claim = {
    workspaceId,
    issueId,
    storageId: issueFile as Id<'_storage'>,
    name: 'plan.txt',
    contentType: 'text/plain',
    role: 'attachment',
    size: null,
  } satisfies Omit<Attachment, '_id' | '_creationTime'>;
  await t.seed([{ table: 'issueMedia', fields: claim }]);
  const [file] = await owner.query(api.attachments.issueFiles, { issueId });
  expectTypeOf(file.createdBy).toEqualTypeOf<Id<'members'> | null>();
  expect(file).toMatchObject({ name: 'plan.txt', createdBy: null, size: null });
  const attached = await owner.mutation(api.filesAccess.attach, { docId, storageId, name: 'notes.txt' });
  const read = await owner.query(api.filesAccess.read, { storageId });
  const [listed] = await owner.query(api.filesAccess.list, { docId });
  const details = await owner.query(api.knowledge.details, { docId });
  const [exported] = await t.batch([{ kind: 'action', path: 'knowledge:exportPage', args: { docId } }]);
  type Export = FunctionReturnType<typeof api.knowledge.exportPage>;
  expectTypeOf<Export['attachments'][number]['size']>().toEqualTypeOf<number | null>();
  expect(exported.status).toBe('success');
  expect(exported.value).toMatchObject({ attachments: [{ storageId, size: null }] });
  expectTypeOf(attached.size).toEqualTypeOf<number | null>();
  expectTypeOf(read!.size).toEqualTypeOf<number | null>();
  expectTypeOf(listed.size).toEqualTypeOf<number | null>();
  expectTypeOf(details!.attachments[0].size).toEqualTypeOf<number | null>();
  for (const result of [attached, read, listed, details?.attachments[0]]) {
    expect(result).toMatchObject({ storageId, name: 'notes.txt', size: null });
  }
});

test('Inbox shows a private hand-off with links and lets the person finish it', async () => {
  const t = setup();
  const owner = await signIn(t, 'Owner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Studio' });
  const { me } = (await owner.query(api.workspaces.get, { workspaceId }))!;
  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Launch' });
  const { id: issue } = await owner.mutation(api.issues.create, { projectId, title: 'Plan' });
  const [id] = await t.seed([
    {
      table: 'handoffs',
      fields: {
        workspaceId,
        memberId: me._id,
        projectId,
        doing: 'Proof',
        state: 'Ready',
        next: 'Check',
        to: 'person',
        writtenBy: 'Editor via Owner',
        links: [issue],
      },
    },
  ]);
  const [note] = await owner.query(api.inbox.handoffs, { workspaceId });
  expect(note.id).toBe(id);
  expect(note.links).toEqual([{ title: 'Plan', path: `/w/${workspaceId}/p/${projectId}/issues/${issue}` }]);
  await owner.mutation(api.inbox.closeHandoff, { workspaceId, id, outcome: 'Checked' });
  expect(await owner.query(api.inbox.handoffs, { workspaceId })).toEqual([]);
});

test('About me keeps lines, history and suggestions, and is read by others only when shared', async () => {
  const t = setup();
  const owner = await signIn(t, 'Owner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Studio' });
  const { me } = (await owner.query(api.workspaces.get, { workspaceId }))!;
  const { line } = await owner.mutation(api.aboutMe.change, { change: 'add', text: 'Likes tea' });
  const [suggestion] = await t.seed([
    {
      table: 'aboutChanges',
      fields: {
        userId: me.userId,
        kind: 'add',
        state: 'waiting',
        after: { id: 'a7', text: 'Works from Delhi', writtenAt: 1, confirmedAt: 1 },
        index: 1,
        at: 1,
        by: 'Claude',
      },
    },
  ]);
  const page = await owner.query(api.aboutMe.get, {});
  const [first] = page.lines;
  expect(page).toEqual({
    lines: [
      {
        id: line,
        text: 'Likes tea',
        old: false,
        writtenBy: 'Owner',
        writtenAt: first.writtenAt,
        confirmedBy: 'Owner',
        confirmedAt: first.writtenAt,
      },
    ],
    used: 9,
    limit: 6000,
    lineLimit: 500,
    mode: 'write',
    sharedWith: [],
    waiting: [
      {
        id: suggestion,
        kind: 'add',
        state: 'waiting',
        by: 'Claude via Owner',
        at: 1,
        canUndo: false,
        after: 'Works from Delhi',
      },
    ],
  });
  await owner.mutation(api.aboutMe.decide, { id: page.waiting[0].id, approve: true });
  await owner.mutation(api.aboutMe.setMode, { mode: 'suggest' });
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId });
  const teammate = await signIn(t, 'Mia');
  await teammate.mutation(api.rooms.enter, { code: display });
  expect(await teammate.query(api.aboutMe.ofMember, { memberId: me._id })).toBeNull();
  await owner.mutation(api.aboutMe.share, { workspaceId, shared: true });
  expect(await teammate.query(api.aboutMe.ofMember, { memberId: me._id })).toEqual({
    name: 'Owner',
    lines: ['Likes tea', 'Works from Delhi'].map((text) => ({ text, old: false, confirmedAt: expect.any(Number) })),
  });
  const paginationOpts = { cursor: null, numItems: 1 };
  const history = await owner.query(api.aboutMe.history, { paginationOpts });
  expect(history).toMatchObject({ page: [{ id: suggestion, state: 'done', canUndo: true }], isDone: false });
  await owner.mutation(api.aboutMe.undo, { id: history.page[0].id });
  expect(await owner.query(api.aboutMe.get, {})).toMatchObject({
    lines: [{ text: 'Likes tea' }],
    mode: 'suggest',
    sharedWith: [workspaceId],
    waiting: [],
  });
  expect(await owner.mutation(api.aboutMe.clearHistory, {})).toBe(3);
});

test('decisions are saved, corrected, replaced and removed, and the brief tells the ones that stand', async () => {
  const t = setup();
  const owner = await signIn(t, 'Owner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Studio' });
  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Launch' });
  const { id: issue } = await owner.mutation(api.issues.create, { projectId, title: 'Plan' });
  const save = (what: string, more: { source?: string; replaces?: Id<'docs'> }) =>
    owner.mutation(api.decisions.create, { workspaceId, projectId, what, why: 'It fits', ...more });
  const list = async (replaced?: boolean) => {
    const { decisions, more } = await owner.query(api.decisions.list, { workspaceId, projectId, replaced });
    expect(more).toBe(false);
    return decisions;
  };
  const old = await save('Ship on Monday', { source: issue });
  const docs = await owner.query(api.docs.list, { workspaceId, projectId });
  expect(docs?.docs.find((d) => d._id === old)?.docType).toBe('decision');
  const [read] = await list();
  expect(read).toEqual({
    id: old,
    what: 'Ship on Monday',
    why: 'It fits',
    cut: false,
    projectId,
    decidedBy: 'Owner',
    savedBy: 'Owner',
    at: expect.any(Number),
    source: { kind: 'issue', id: issue, title: 'Plan', path: `/w/${workspaceId}/p/${projectId}/issues/${issue}` },
    stands: true,
    replacedBy: null,
    revision: read.revision,
    path: `/w/${workspaceId}/p/${projectId}/docs/${old}`,
  });
  await owner.action(api.decisions.update, { id: old, why: 'People wait', decidedBy: 'Mia', revision: read.revision });
  const id = await save('Ship on Friday', { source: 'Planning chat', replaces: old });
  expect(await list(true)).toMatchObject([
    { id, stands: true, source: { kind: 'conversation', title: 'Planning chat' } },
    { id: old, why: 'People wait', decidedBy: 'Mia', stands: false, replacedBy: { id, what: 'Ship on Friday' } },
  ]);
  const brief = await owner.query(api.brief.read, { workspaceId, projectId });
  expect(brief?.text).toContain('- Ship on Friday (LAU). Why: It fits. Decided by Owner on ');
  expect(brief?.text).not.toContain('Ship on Monday');
  await owner.mutation(api.decisions.replace, { id: old, by: null });
  await owner.mutation(api.decisions.remove, { id });
  expect((await list()).map((d) => d.what)).toEqual(['Ship on Monday']);
});

test('Today returns the local day containing the recorded issue creation', async () => {
  const t = setup();
  const owner = await signIn(t, 'Owner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Studio' });
  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Launch' });
  const { id } = await owner.mutation(api.issues.create, { projectId, title: 'Retina exports' });
  const { issue } = (await owner.query(api.issues.get, { issueId: id }))!;
  const date = new Date(issue._creationTime + 19_800_000).toISOString().slice(0, 10);
  const timeZone = 'Asia/Kolkata';
  const day = await owner.query(api.today.day, { workspaceId, date, timeZone });
  expect(day).toMatchObject({
    date,
    timeZone,
    startsAt: Date.parse(date + 'T00:00:00+05:30'),
    moreMoments: false,
    moments: [
      {
        kind: 'issueCreated',
        projectId,
        title: 'Owner created Retina exports',
        actor: { kind: 'member', name: 'Owner' },
        target: { type: 'issue', id },
        detail: null,
      },
    ],
  });
  expect(day.endsAt - day.startsAt).toBe(86_400_000);
  expect(day.buckets).toHaveLength(96);
  expect(day.buckets[Math.floor((issue._creationTime - day.startsAt) / 900_000)].count).toBeGreaterThan(0);
});

test('a person reads what their connection asks to do, answers it and sets what it may do', async () => {
  const t = setup();
  const owner = await signIn(t, 'Owner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Studio' });
  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Launch' });
  const { id: issueId, key } = await owner.mutation(api.issues.create, { projectId, title: 'Old plan' });
  const { id: connectionId, key: token } = await owner.mutation(api.keys.create, { workspaceId, label: 'Laptop' });
  const call = async (action: string, args: object) => {
    const answer = await t.fetch('/api/agent', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'claude@laptop', action, args }),
    });
    return (await answer.json()) as { result: { status: string; request: Id<'runRequests'> } };
  };
  await call('checkin', {});
  const settings = async () => (await owner.query(api.permissions.get, { connectionId })).groups;
  expect(await settings()).toContainEqual({ group: 'delete', name: 'Delete', setting: 'ask', default: 'ask' });

  const args = { kind: 'issue', id: key, confirm: key };
  const { result } = await call('delete_forever', args);
  expect(result.status).toBe('waiting');
  const [asked] = await owner.query(api.approvals.list, { workspaceId });
  expectTypeOf(asked.group).toEqualTypeOf<PermissionGroup>();
  expect(asked).toEqual({
    _id: result.request,
    _creationTime: expect.any(Number),
    asker: 'claude@laptop',
    action: 'delete_forever',
    does: 'delete something forever',
    group: 'delete',
    groupName: 'Delete',
    about: [{ id: issueId, title: `${key} Old plan`, place: 'Launch', path: `/w/${workspaceId}/p/${projectId}/issues/${issueId}` }],
    names: { me: 'claude@laptop' },
    args,
    expiresAt: expect.any(Number),
  });
  const decide = { requestId: result.request, decision: 'always' } as const;
  expect(await owner.action(api.approvals.decide, decide)).toEqual({ status: 'done' });
  expect(await owner.query(api.approvals.list, { workspaceId })).toEqual([]);
  expect(await owner.query(api.issues.get, { issueId })).toBeNull();
  expect((await settings()).find((g) => g.group === 'delete')?.setting).toBe('allow');
  await owner.mutation(api.permissions.set, { connectionId, group: 'issues', setting: 'off' });
  expect((await settings()).find((g) => g.group === 'issues')?.setting).toBe('off');
});

test('the core answers the Share window with the levels, people, invitations and link the UI draws', async () => {
  const t = setup();
  const owner = await signIn(t, 'Owner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Studio' });
  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Launch' });
  const sent = await owner.mutation(api.sharing.share, { projectId, email: 'bea@example.com' });
  if (sent.status !== 'invited') throw new Error(`expected an invitation, not ${sent.status}`);
  expect(sent).toMatchObject({ email: 'bea@example.com', level: 'view', agents: 'view' });
  const link = await owner.mutation(api.sharing.setLink, { projectId, level: 'comment' });
  const cat = await signIn(t, 'Cat');
  expect(await cat.mutation(api.rooms.enter, { code: link!.code })).toMatchObject({ ok: true, projectId });

  const window = await owner.query(api.sharing.project, { projectId });
  expect(window).toEqual({
    projectId,
    name: 'Launch',
    canShare: true,
    people: [
      expect.objectContaining({ name: 'Owner', role: 'owner', via: 'admin', you: true, canChange: false, level: 'edit' }),
      expect.objectContaining({ name: 'Cat', role: 'guest', via: 'project', you: false, canChange: true, level: 'comment' }),
    ],
    levels: ['view', 'comment', 'edit'],
    canStartAgents: true,
    canLink: true,
    invite: 'link',
    invitations: [
      {
        codeId: sent.codeId,
        code: sent.code,
        path: `/join/${sent.code}`,
        level: 'view',
        agents: 'view',
        expiresAt: sent.expiresAt,
        email: 'bea@example.com',
      },
    ],
    link: { codeId: link!.codeId, code: link!.code, path: link!.path, level: 'comment', agents: 'view' },
    guests: { limit: null, used: 1, left: null },
  });
  const { memberId } = window!.people[1];
  const changed = await owner.mutation(api.sharing.setLevel, { projectId, memberId, level: 'edit' });
  expect(changed).toEqual({ memberId, level: 'edit', agents: 'view' });
  const seen = await cat.query(api.sharing.project, { projectId });
  expect(seen).toMatchObject({ canShare: false, reason: 'Guests cannot share projects', levels: [], guests: null });
  await owner.mutation(api.sharing.setMembersCanShare, { workspaceId, on: true });
  expect((await owner.query(api.workspaces.get, { workspaceId }))?.workspace.membersCanShare).toBe(true);
  const stopped = await owner.mutation(api.sharing.stop, { projectId, memberId });
  expect(stopped).toEqual({ memberId, leftWorkspace: true });
  expect(await cat.query(api.sharing.project, { projectId })).toBeNull();
});
