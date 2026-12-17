import { expect, test, vi } from 'vitest';
import { Step, Transform } from '@tiptap/pm/transform';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { setup, signIn } from '../tests/setup';
import { ALL_EDIT } from './lib/access';
import { blocksNode, documentSchema, parseDocument } from './lib/document';
import { recordUpload } from '../server/engine/runtime';

async function world() {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Typing' });
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId, perms: ALL_EDIT });
  const priya = await signIn(t, 'Priya');
  await priya.mutation(api.rooms.enter, { code: display });
  const docId = await owner.mutation(api.docs.create, { workspaceId, title: 'Notes' });
  await t.finishAllScheduledFunctions(() => {});
  const row = async () => (await owner.query(api.docs.get, { docId }))!.doc;
  /** The live page as an editor would hold it, read without recording anything. */
  const live = async () => {
    const snapshot = await owner.query(api.prosemirror.getSnapshot, { id: docId });
    if (snapshot.content === null) throw new Error('No snapshot');
    const transform = new Transform(parseDocument(snapshot.content));
    const next = await owner.query(api.prosemirror.getSteps, { id: docId, version: snapshot.version });
    for (const step of next.steps) transform.step(Step.fromJSON(documentSchema(), JSON.parse(step)));
    return { doc: transform.doc, version: snapshot.version + next.steps.length };
  };
  /** One keystroke batch from `who`: the page's text becomes `text`. */
  const type = async (who: typeof owner, text: string, more: unknown[] = []) => {
    const current = await live();
    const incoming = blocksNode([{ id: 'typed', type: 'paragraph', content: text }, ...more]);
    const tr = new Transform(current.doc).replaceWith(
      1,
      1 + current.doc.firstChild!.content.size,
      incoming.firstChild!.content,
    );
    return who.mutation(api.prosemirror.submitSteps, {
      id: docId,
      version: current.version,
      clientId: 'editor',
      steps: tr.steps.map((s) => JSON.stringify(s.toJSON())),
    });
  };
  const history = () => owner.query(api.docs.revisions, { docId });
  return { t, owner, priya, workspaceId, docId, row, type, history };
}

test('typing stores steps at once but writes the page row once it settles, not per batch', async () => {
  const { t, owner, docId, row, type, history } = await world();
  const before = await row();
  const pageWrites = () => t.notices.filter((notice) => notice.tables.includes('docs')).length;
  const writes = pageWrites();
  // All five batches belong to one editing window, even on a busy database.
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    for (const text of ['H', 'He', 'Hel', 'Hell', 'Hello']) expect(await type(owner, text)).toEqual({ status: 'synced' });
    // Nothing that lists or opens pages is woken by the keystrokes.
    expect(pageWrites()).toBe(writes);
    expect((await row()).revision).toBe(before.revision);
    // Every batch is stored: another editor loading the page sees it all.
    const snapshot = await owner.query(api.prosemirror.getSteps, { id: docId, version: 1 });
    expect(snapshot.steps.length).toBeGreaterThan(0);
  } finally {
    vi.useRealTimers();
  }
  await t.finishAllScheduledFunctions(() => {});
  const after = await row();
  expect(after.markdown).toBe('Hello\n');
  expect(after.revision).toBe((before.revision ?? 0) + 1);
  expect(pageWrites()).toBeGreaterThan(writes);
  expect((await history())[0]).toMatchObject({ revision: after.revision, reason: 'human edit', markdown: 'Hello\n' });
});

test('a guard taken before typing still fails while the typing waits to settle', async () => {
  const { t, owner, docId, row, type } = await world();
  const before = await row();
  await type(owner, 'Typed by a person');
  await expect(
    owner.action(internal.docsNode.writeDocument, {
      docId,
      markdown: 'Stale agent text',
      expectedRevision: before.revision,
    }),
  ).rejects.toThrow(/Document changed/);
  // A read records the typing, so its revision covers what it returns.
  const read = await owner.action(internal.docsNode.readDocument, { docId });
  expect(read.markdown).toBe('Typed by a person\n');
  expect(read.revision).toBe((before.revision ?? 0) + 1);
  await t.finishAllScheduledFunctions(() => {});
  expect((await row()).revision).toBe(read.revision);
});

test('two people typing within one window get a revision each, and only the typist skips the guard', async () => {
  const { t, owner, priya, docId, row, type, history } = await world();
  const before = await row();
  await type(owner, 'Rohit wrote this');
  await type(priya, 'Priya rewrote this');
  // Priya's view predates Rohit's recorded typing, so her status change is refused.
  await expect(
    priya.mutation(api.knowledge.updateMetadata, { docId, status: 'in_review', expectedRevision: before.revision }),
  ).rejects.toThrow(/Document changed/);
  await t.finishAllScheduledFunctions(() => {});
  const [latest, previous] = await history();
  expect(previous).toMatchObject({ markdown: 'Rohit wrote this\n', reason: 'human edit' });
  expect(latest).toMatchObject({ markdown: 'Priya rewrote this\n', reason: 'human edit' });
  expect(latest.createdBy).not.toBe(previous.createdBy);
  // Rohit's own typing does not make his view stale.
  const seen = (await row()).revision;
  await type(owner, 'Rohit again');
  await owner.mutation(api.knowledge.updateMetadata, { docId, status: 'in_review', expectedRevision: seen });
  expect((await row()).markdown).toBe('Rohit again\n');
  await t.finishAllScheduledFunctions(() => {});
  expect((await row()).status).toBe('in_review');
  void (docId as Id<'docs'>);
});

test('typing cannot paste in a file another page holds, only one of its own (KOB-406)', async () => {
  const { t, owner, workspaceId, docId, type } = await world();
  const otherId = await owner.mutation(api.docs.create, { workspaceId, title: 'Other' });
  const memberId = (await owner.query(api.members.list, { workspaceId }))[0].member._id;
  const claimed = (page: Id<'docs'>, path: string) =>
    t.run(async (ctx) => {
      const storageId = (await recordUpload({
        path, store: 'postgres', key: path, workspaceId, owner: memberId, size: 3, sha256: 'test', contentType: 'image/png',
      })) as Id<'_storage'>;
      await ctx.db.insert('docMedia', { workspaceId, docId: page, storageId, name: 'Image', size: 3, contentType: 'image/png', createdBy: memberId });
      return storageId;
    });
  const image = (storageId: string) => [{ id: 'pasted', type: 'image', props: { url: `atlas://file/${storageId}` } }];
  const theirs = await claimed(otherId, 'their-image');
  await expect(type(owner, 'Pasted', image(theirs))).rejects.toThrow(
    'That file is attached to another page. Upload it to this page instead.',
  );
  const ours = await claimed(docId, 'our-image');
  expect(await type(owner, 'Pasted', image(ours))).toEqual({ status: 'synced' });
});
