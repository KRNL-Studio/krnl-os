// @mentions in pages (KOB-60): who the picker offers, the one inbox item each mention sends, and
// Markdown that keeps them.
import { expect, test } from 'vitest';
import { Step, Transform } from '@tiptap/pm/transform';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { setup, signIn } from '../tests/setup';
import { sha256 } from './keys';
import { blocksNode, documentSchema, parseDocument } from './lib/document';

const ALL = { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'view' } as const;
type Who = Awaited<ReturnType<typeof signIn>>;
type Inline =
  | string
  | { type: 'mention'; props: { memberId: string; name: string } }
  | { type: 'text'; text: string; styles: object };

async function world() {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const ws = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  const vale = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Vale' });
  const other = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Other' });
  const join = async (name: string, opts: Record<string, unknown> = {}) => {
    const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws, ...opts });
    const who = await signIn(t, name);
    await who.mutation(api.rooms.enter, { code: display });
    const members = await owner.query(api.members.list, { workspaceId: ws });
    return { who, id: members.find((m) => m.member.name === name)!.member._id };
  };
  const priya = await join('Priya', { perms: ALL });
  // Guests: one let into Vale, where the page is, and one into Other only.
  const client = await join('Client', { projectId: vale, perms: ALL });
  const outsider = await join('Outsider', { projectId: other, perms: ALL });
  const docId = await owner.mutation(api.docs.create, { workspaceId: ws, projectId: vale, title: 'Launch plan' });
  await t.finishAllScheduledFunctions(() => {});

  const live = async () => {
    const snapshot = await owner.query(api.prosemirror.getSnapshot, { id: docId });
    if (snapshot.content === null) throw new Error('No snapshot');
    const transform = new Transform(parseDocument(snapshot.content));
    const next = await owner.query(api.prosemirror.getSteps, { id: docId, version: snapshot.version });
    for (const step of next.steps) transform.step(Step.fromJSON(documentSchema(), JSON.parse(step)));
    return { doc: transform.doc, version: snapshot.version + next.steps.length };
  };
  /** One batch of typing by `who`: the page becomes these blocks, then the typing settles. */
  const type = async (who: Who, blocks: { id: string; content: Inline[] }[]) => {
    const current = await live();
    const incoming = blocksNode(blocks.map((b) => ({ id: b.id, type: 'paragraph', content: b.content })));
    const tr = new Transform(current.doc).replaceWith(0, current.doc.content.size, incoming.content);
    const sent = await who.mutation(api.prosemirror.submitSteps, {
      id: docId,
      version: current.version,
      clientId: 'editor',
      steps: tr.steps.map((s) => JSON.stringify(s.toJSON())),
    });
    expect(sent).toEqual({ status: 'synced' });
    await t.finishAllScheduledFunctions(() => {});
  };
  const mentions = async (who: Who) =>
    (await who.query(api.inbox.list, { workspaceId: ws })).filter((i) => i.n.kind === 'mention' && i.n.docId === docId);
  return { t, owner, ws, vale, priya, client, outsider, docId, type, mentions };
}

const named = (memberId: string, name: string) => ({ type: 'mention' as const, props: { memberId, name } });
const text = (s: string) => ({ type: 'text' as const, text: s, styles: {} });

test('a mention sends one inbox item linking to its block, and a later edit that keeps it sends nothing', async () => {
  const w = await world();
  await w.type(w.owner, [
    { id: 'intro', content: [text('Venue is booked. '), named(w.priya.id, 'Priya'), text(' to confirm catering.')] },
  ]);
  const [first, ...rest] = await w.mentions(w.priya.who);
  expect(rest).toEqual([]);
  expect(first.n).toMatchObject({
    kind: 'mention',
    title: 'Launch plan',
    blockId: 'intro',
    preview: 'Venue is booked. @Priya to confirm catering.',
  });
  expect(first.projectId).toBe(w.vale);
  expect(first.actor?.name).toBe('Rohit');

  // More typing around it, then the paragraph split so the mention moves to a new block: still one item.
  await w.type(w.owner, [
    {
      id: 'intro',
      content: [text('Venue is booked. '), named(w.priya.id, 'Priya'), text(' to confirm catering by Friday.')],
    },
  ]);
  await w.type(w.owner, [
    { id: 'intro', content: [text('Venue is booked.')] },
    { id: 'split', content: [named(w.priya.id, 'Priya'), text(' to confirm catering by Friday.')] },
  ]);
  expect(await w.mentions(w.priya.who)).toHaveLength(1);

  // Naming her again elsewhere is a new mention: one more item, at the new block.
  await w.type(w.owner, [
    { id: 'intro', content: [text('Venue is booked.')] },
    { id: 'split', content: [named(w.priya.id, 'Priya'), text(' to confirm catering by Friday.')] },
    { id: 'budget', content: [text('Budget: '), named(w.priya.id, 'Priya'), text(' again, please.')] },
  ]);
  const items = await w.mentions(w.priya.who);
  expect(items.map((i) => i.n.blockId).sort()).toEqual(['budget', 'intro']);
  // The writer is never told about themselves.
  await w.type(w.owner, [
    { id: 'self', content: [named((await w.owner.query(api.workspaces.get, { workspaceId: w.ws }))!.me._id, 'Rohit')] },
  ]);
  expect(await w.mentions(w.owner)).toEqual([]);
});

test('the picker offers only those who can read the page, and a guest who cannot is never told', async () => {
  const w = await world();
  const offered = async (who: Who) =>
    (await who.query(api.docs.mentionable, { docId: w.docId })).map((c) => c.name).sort();
  // The outsider, a guest of another project, cannot read the page, so nobody is offered them.
  expect(await offered(w.owner)).toEqual(['Client', 'Priya', 'Rohit']);
  expect(await offered(w.client.who)).toEqual(['Client', 'Priya', 'Rohit']);
  // Someone who cannot open the page is answered nothing.
  expect(await offered(w.outsider.who)).toEqual([]);

  // Named anyway (a page written by an agent can name anyone by id): the outsider is told nothing.
  await w.type(w.owner, [
    { id: 'a', content: [named(w.outsider.id, 'Outsider'), text(' and '), named(w.client.id, 'Client')] },
  ]);
  // Not just hidden from their inbox: no item is written for them at all.
  const rows = await w.t.run((ctx) => ctx.db.query('notifications').collect());
  expect(rows.filter((n) => n.docId === w.docId).map((n) => n.recipientId)).toEqual([w.client.id]);
  expect(await w.mentions(w.client.who)).toHaveLength(1);
});

test('Markdown keeps mentions both ways: an agent names someone, reads it back, and writing it again tells no one', async () => {
  const w = await world();
  const before = (await w.owner.query(api.docs.get, { docId: w.docId }))!.doc;
  const markdown = `Ask [@Priya](mention:${w.priya.id}) about the venue.\n`;
  await w.owner.action(internal.docsNode.writeDocument, {
    docId: w.docId,
    markdown,
    expectedRevision: before.revision,
  });
  const items = await w.mentions(w.priya.who);
  expect(items).toHaveLength(1);
  expect(items[0].n.preview).toBe('Ask @Priya about the venue.');

  // Stored as a node, not text: the page's blocks hold her id.
  const row = (await w.owner.query(api.docs.get, { docId: w.docId }))!.doc;
  expect(JSON.stringify(row.blocks)).toContain(`"memberId":"${w.priya.id}"`);
  const read = await w.owner.action(internal.docsNode.readDocument, { docId: w.docId });
  expect(read.markdown).toBe(markdown);

  // Renamed: the page reads with her name now.
  await w.priya.who.mutation(api.users.rename, { name: 'Priya Shah' });
  const renamed = await w.owner.action(internal.docsNode.readDocument, { docId: w.docId });
  expect(renamed.markdown).toBe(`Ask [@Priya Shah](mention:${w.priya.id}) about the venue.\n`);

  // Written back as read: the mention is kept and nobody hears again.
  await w.owner.action(internal.docsNode.writeDocument, {
    docId: w.docId,
    markdown: renamed.markdown,
    expectedRevision: renamed.revision,
  });
  expect(await w.mentions(w.priya.who)).toHaveLength(1);
  expect((await w.owner.action(internal.docsNode.readDocument, { docId: w.docId })).markdown).toBe(renamed.markdown);
});

test('an agent imports a page that names someone, and export and doc_read give the mention back', async () => {
  const w = await world();
  const { key } = await w.owner.mutation(api.keys.create, { workspaceId: w.ws, label: 'Importer' });
  const call = async (action: string, args: Record<string, unknown>) => {
    const response = await w.t.fetch('/api/agent', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'scribe@rog', action, args }),
    });
    const body = (await response.json()) as { result?: any; error?: { message: string } };
    expect(body.error).toBeUndefined();
    return body.result;
  };
  const line = `Venue walk-through with [@Priya](mention:${w.priya.id}).`;
  const imported = await call('knowledge_import', {
    sourceId: 'wiki:venue',
    sourceHash: 'v1',
    title: 'Venue',
    project: 'Vale',
    markdown: `${line}\n`,
  });
  const told = (await w.priya.who.query(api.inbox.list, { workspaceId: w.ws })).filter(
    (i) => i.n.kind === 'mention' && i.n.docId === imported.id,
  );
  expect(told).toHaveLength(1);
  expect(told[0].n.preview).toBe('Venue walk-through with @Priya.');

  expect((await call('doc_read', { id: imported.id })).markdown.trim()).toBe(line);
  const exported = (await call('knowledge_export', { project: 'Vale' })).documents.find(
    (d: { id: string }) => d.id === imported.id,
  );
  expect(exported.markdown.trim()).toBe(line);

  // Importing the same source again keeps the mention and tells nobody twice.
  await call('knowledge_import', {
    sourceId: 'wiki:venue',
    sourceHash: 'v2',
    title: 'Venue',
    project: 'Vale',
    markdown: `${line} Bring the floor plan.\n`,
    expectedRevision: imported.revision,
  });
  expect(
    (await w.priya.who.query(api.inbox.list, { workspaceId: w.ws })).filter(
      (i) => i.n.kind === 'mention' && i.n.docId === imported.id,
    ),
  ).toHaveLength(1);
});

/** The page's Markdown, written by `who` (the owner unless given) over whatever revision it is at. */
const writeAs = async (w: Awaited<ReturnType<typeof world>>, markdown: string, who: Who = w.owner) => {
  const { revision } = (await w.owner.query(api.docs.get, { docId: w.docId }))!.doc;
  return await who.action(api.docs.write, { docId: w.docId, markdown, expectedRevision: revision });
};

test('restoring an earlier revision names nobody anew: they were told when it was first written', async () => {
  const w = await world();
  await writeAs(w, `[@Priya](mention:${w.priya.id}) please review the venue.\n`);
  const named = (await w.owner.query(api.docs.get, { docId: w.docId }))!.doc.revision!;
  // Someone else takes the mention out, so the earlier revision is kept apart from this one.
  await writeAs(w, 'No longer assigned.\n', w.client.who);
  expect(await w.mentions(w.priya.who)).toHaveLength(1);
  const { revision } = (await w.owner.query(api.docs.get, { docId: w.docId }))!.doc;
  await w.owner.action(api.docs.restore, { docId: w.docId, revision: named, expectedRevision: revision });
  expect((await w.owner.action(internal.docsNode.readDocument, { docId: w.docId })).markdown).toContain(
    `mention:${w.priya.id}`,
  );
  expect(await w.mentions(w.priya.who)).toHaveLength(1);
  // Naming her again by hand, after the page had stopped naming her, is a new mention.
  await writeAs(w, 'No longer assigned.\n');
  await writeAs(w, `[@Priya](mention:${w.priya.id}) after all.\n`);
  expect(await w.mentions(w.priya.who)).toHaveLength(2);
});

test('someone who has left keeps the name they were named by, in Markdown as on the page', async () => {
  const w = await world();
  await writeAs(w, `[@Priya](mention:${w.priya.id}) please review.\n`);
  await w.owner.mutation(api.members.remove, { memberId: w.priya.id });
  await w.priya.who.mutation(api.users.rename, { name: 'Private name after leaving' });
  const read = await w.owner.action(internal.docsNode.readDocument, { docId: w.docId });
  expect(read.markdown).toBe(`[@Priya](mention:${w.priya.id}) please review.\n`);
});

test('an agent is offered and told only when its device owner can read the page too', async () => {
  const w = await world();
  await w.owner.mutation(api.members.setRole, { memberId: w.priya.id, role: 'admin' });
  const key = await w.priya.who.mutation(api.keys.create, { workspaceId: w.ws, label: 'Review device' });
  const call = async (action: string, args: Record<string, unknown> = {}) => {
    const r = await w.t.fetch('/api/agent', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'authorization': `Bearer ${key.key}` },
      body: JSON.stringify({ agent: 'review@device', action, args }),
    });
    return { status: r.status, ...((await r.json()) as { error?: unknown; result?: any }) };
  };
  try {
    await call('checkin');
    const agent = (await w.owner.query(api.members.list, { workspaceId: w.ws })).find(
      (x) => x.member.name === 'review@device',
    )!.member;
    const offered = async () => (await w.owner.query(api.docs.mentionable, { docId: w.docId })).map((c) => c.id);
    expect(await offered()).toContain(agent._id);
    // A folder the agent is let into but its owner, no longer an admin, is not.
    const folder = await w.owner.mutation(api.folders.create, { projectId: w.vale, name: 'Restricted' });
    await w.owner.mutation(api.folders.setAccess, { folderId: folder, members: [agent._id] });
    await w.owner.mutation(api.folders.file, { kind: 'doc', id: w.docId, folderId: folder });
    await w.owner.mutation(api.members.setRole, { memberId: w.priya.id, role: 'member' });
    expect((await call('doc_read', { id: w.docId })).error).toBeDefined();
    expect(await offered()).not.toContain(agent._id);
    await writeAs(w, `[@review](mention:${agent._id}) please check.\n`);
    const rows = await w.t.run((ctx) => ctx.db.query('notifications').collect());
    expect(rows.filter((n) => n.docId === w.docId).map((n) => n.recipientId)).toEqual([]);
  } finally {
    await w.owner.mutation(api.keys.revoke, { keyId: key.id });
  }
});

test('a mention in a table tells them once, with the row as the preview', async () => {
  const w = await world();
  await writeAs(w, `| Who | Task |\n| --- | --- |\n| [@Priya](mention:${w.priya.id}) | Review payroll |\n`);
  const [item, ...more] = await w.mentions(w.priya.who);
  expect(more).toEqual([]);
  expect(item.n.preview).toBe('Who Task @Priya Review payroll');
});

test('a mention must name a member id and nothing else', async () => {
  const w = await world();
  const before = (await w.owner.query(api.docs.get, { docId: w.docId }))!.doc;
  const write = (content: unknown[]) =>
    w.owner.action(internal.docsNode.writeDocument, {
      docId: w.docId,
      blocks: [{ type: 'paragraph', content }],
      expectedRevision: before.revision,
    });
  await expect(write([{ type: 'mention', props: { memberId: 'not an id!', name: 'X' } }])).rejects.toThrow(
    /Invalid mention/,
  );
  await expect(write([{ type: 'mention', props: { memberId: w.priya.id, name: 'P', role: 'owner' } }])).rejects.toThrow(
    /Unknown document content field/,
  );
  await expect(
    write([
      {
        type: 'link',
        href: 'https://x.test',
        content: [{ type: 'mention', props: { memberId: w.priya.id, name: 'P' } }],
      },
    ]),
  ).rejects.toThrow(/Unsupported inline content type/);
  expect(await w.mentions(w.priya.who)).toEqual([]);
});

test('an unknown or removed id is kept in the page and tells nobody', async () => {
  const w = await world();
  const ghost = 'k17abcdefghijklmnopqrstuvwx' as Id<'members'>;
  await w.type(w.owner, [{ id: 'g', content: [named(ghost, 'Ghost'), text(' was here')] }]);
  const read = await w.owner.action(internal.docsNode.readDocument, { docId: w.docId });
  expect(read.markdown).toBe(`[@Ghost](mention:${ghost}) was here\n`);
});

test("a guest's mention tells no one their directory hides", async () => {
  const w = await world();
  // An agent on the owner's device holds a workspace-wide grant: it reads the page, and a guest of Vale does not see it.
  const { key } = await w.owner.mutation(api.keys.create, { workspaceId: w.ws, label: 'ROG' });
  await w.t.mutation(internal.agentApi.call, { tokenHash: await sha256(key), agent: 'codex@rog', action: 'checkin', args: {} });
  const codexId = (await w.owner.query(api.members.list, { workspaceId: w.ws })).find((m) => m.member.name === 'codex@rog')!.member._id;
  const told = () =>
    w.t.run((ctx) => ctx.db.query('notifications').withIndex('by_recipientId_and_doneAt', (q) => q.eq('recipientId', codexId)).take(50));
  await w.type(w.client.who, [{ id: 'a', content: [named(codexId, 'codex@rog'), text(' check the venue')] }]);
  expect(await told()).toEqual([]);
  // A member's mention of the same agent tells it.
  await w.type(w.priya.who, [
    { id: 'a', content: [named(codexId, 'codex@rog'), text(' check the venue')] },
    { id: 'b', content: [named(codexId, 'codex@rog'), text(' and the menu')] },
  ]);
  expect((await told()).map((n) => n.docId)).toEqual([w.docId]);
});
