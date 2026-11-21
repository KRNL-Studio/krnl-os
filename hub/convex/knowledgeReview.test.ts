import { afterEach, expect, test, vi } from 'vitest';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { setup, signIn } from '../tests/setup';
import { sha256 } from './keys';
import { shownStatus } from '../shared/knowledgeStatus';
import type { SearchHit } from './knowledge';

afterEach(() => vi.restoreAllMocks());

async function world() {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const ws = await owner.mutation(api.workspaces.create, { name: 'Knowledge' });
  const { key } = await owner.mutation(api.keys.create, { workspaceId: ws, label: 'Review tests' });
  const tokenHash = await sha256(key);
  await t.mutation(internal.agentApi.call, { tokenHash, agent: 'writer', action: 'checkin', args: {} });
  const agent = (action: string, args: Record<string, unknown>) =>
    (action === 'doc_metadata'
      ? t.mutation(internal.agentApi.call, { tokenHash, agent: 'writer', action, args })
      : t.action(internal.knowledgeTransport.call, { tokenHash, agent: 'writer', action, args })) as Promise<{
      documentId: Id<'docs'>;
      revision: number;
    }>;
  const doc = async (docId: Id<'docs'>) => (await owner.query(api.docs.get, { docId }))!.doc;
  const created = await agent('doc_write', {
    title: 'Refund policy',
    markdown: 'Refunds within 30 days',
    create: true,
  });
  return { t, owner, ws, key, agent, doc, docId: created.documentId };
}

test('agent tag edits check the metadata version returned by doc_details', async () => {
  const { t, key, docId, doc } = await world();
  const http = async (action: string, args: Record<string, unknown>) => {
    const response = await t.fetch('/api/agent', {
      method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'writer', action, args }),
    });
    return { status: response.status, ...await response.json() };
  };
  const details = await http('doc_details', { id: docId });
  expect(details.status).toBe(200);
  const expectedMetadataVersion = details.result.doc.metadataVersion ?? 0;
  expect(await http('doc_metadata', { id: docId, tags: ['first'], expectedMetadataVersion })).toMatchObject({ status: 200 });
  expect(await http('doc_metadata', { id: docId, tags: ['stale'], expectedMetadataVersion })).toMatchObject({
    status: 409, error: { code: 'conflict', message: 'These details changed since you opened them; review the current details before saving' },
  });
  expect(await http('doc_metadata', { id: docId, tags: ['versionless'] })).toMatchObject({
    status: 400, error: { code: 'bad_request', message: 'expectedMetadataVersion is required when replacing tags' },
  });
  expect(await doc(docId)).toMatchObject({ tags: ['first'], metadataVersion: expectedMetadataVersion + 1 });
});

test('an approval past its review date shows as overdue, to the library, search and agents', async () => {
  expect(shownStatus({ status: 'approved', reviewDueAt: 10 }, 9)).toBe('approved');
  expect(shownStatus({ status: 'approved', reviewDueAt: 10 }, 10)).toBe('review_overdue');
  expect(shownStatus({ status: 'in_review', reviewDueAt: 10 }, 20)).toBe('in_review');
  expect(shownStatus({}, 20)).toBe('draft');
  const { owner, ws, doc, docId } = await world();
  await owner.mutation(api.knowledge.updateMetadata, { docId, status: 'in_review' });
  const reviewDueAt = Date.now() + 60_000;
  await owner.mutation(api.knowledge.updateMetadata, {
    docId,
    status: 'approved',
    reviewDueAt,
    expectedRevision: (await doc(docId)).revision,
  });
  const search = async () =>
    (
      (await owner.query(api.knowledge.search, {
        workspaceId: ws,
        workspace: true,
        q: 'refunds',
        paginationOpts: { numItems: 5, cursor: null },
      })) as { page: SearchHit[] }
    ).page[0];
  const library = async () =>
    (await owner.query(api.knowledge.page, { workspaceId: ws, paginationOpts: { numItems: 5, cursor: null } })).page[0];
  expect((await search()).status).toBe('approved');
  expect((await library()).shownStatus).toBe('approved');
  vi.spyOn(Date, 'now').mockReturnValue(reviewDueAt + 1);
  expect((await search()).status).toBe('review_overdue');
  expect((await library()).shownStatus).toBe('review_overdue');
  // Approving again renews it: the passed review date is met.
  await owner.mutation(api.knowledge.updateMetadata, {
    docId,
    status: 'approved',
    expectedRevision: (await doc(docId)).revision,
  });
  expect((await doc(docId)).reviewDueAt).toBeUndefined();
  expect((await doc(docId)).reviewedAt).toBe(reviewDueAt + 1);
  expect((await search()).status).toBe('approved');
});

test('approval names the revision the person read, so content an agent replaced is not approved unseen', async () => {
  const { owner, agent, doc, docId } = await world();
  await agent('doc_metadata', { id: docId, status: 'in_review' });
  const reviewed = (await doc(docId)).revision;
  // While the reviewer reads, the agent replaces the page and asks for review again.
  await agent('doc_write', {
    id: docId,
    markdown: 'Refunds are never given',
    expectedRevision: reviewed,
  });
  expect((await doc(docId)).status).toBe('draft');
  await agent('doc_metadata', { id: docId, status: 'in_review' });
  await expect(owner.mutation(api.knowledge.updateMetadata, { docId, status: 'approved' })).rejects.toThrow(
    'Approve the revision you reviewed',
  );
  await expect(
    owner.mutation(api.knowledge.updateMetadata, { docId, status: 'approved', expectedRevision: reviewed }),
  ).rejects.toThrow('Document changed');
  expect((await doc(docId)).status).toBe('in_review');
  const current = (await doc(docId)).revision;
  expect(current).toBeGreaterThan(reviewed ?? 0);
  await owner.mutation(api.knowledge.updateMetadata, { docId, status: 'approved', expectedRevision: current });
  expect((await doc(docId)).status).toBe('approved');
});
