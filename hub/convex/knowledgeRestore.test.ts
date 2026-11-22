import { expect, test, vi } from 'vitest';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { sha256 } from './keys';
import { restoredAttachmentMetadata } from './knowledgeRestore';
import { blocksNode, documentBlocks } from './lib/document';
import { recordUpload } from '../server/engine/runtime';
import { publicOrigin } from '../server/files';
import { setup, signIn } from '../tests/setup';

async function world() {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Knowledge' });
  const folderId = await owner.mutation(api.folders.create, { projectId, name: 'Recovery' });
  const { key, id: keyId } = await owner.mutation(api.keys.create, { workspaceId, label: 'Recovery device' });
  const caller = { tokenHash: await sha256(key), agent: 'recovery@rog' };
  const restore = (args: Record<string, unknown>) =>
    t.action(internal.knowledgeRestore.call, { ...args, ...caller } as never);
  const read = (docId: Id<'docs'>) => owner.action(internal.docsNode.readDocument, { docId });
  const create = async (title: string) => {
    const id = await owner.mutation(api.docs.create, { workspaceId, projectId, folderId, title });
    await t.finishAllScheduledFunctions(() => {});
    return id;
  };
  return { t, owner, workspaceId, projectId, folderId, keyId, caller, restore, read, create };
}
const text = (value: string) => [{ type: 'text', text: value, styles: {} }];
const scope = { project: 'Knowledge', folder: 'Recovery' };

test('copy creates parent-first rich live pages as drafts without restoring review or source authority', async () => {
  const { restore, read, owner, workspaceId } = await world();
  const parent = await restore({
    document: { _id: 'archiveParent', title: 'Parent', markdown: 'Parent text' },
    mode: 'copy',
    phase: 'content',
    ...scope,
  });
  const blocks = [
    {
      id: 'toggle',
      type: 'toggleListItem',
      content: text('Details'),
      children: [{ id: 'nested', type: 'paragraph', content: text('Nested text') }],
    },
    {
      id: 'table',
      type: 'table',
      content: {
        type: 'tableContent',
        headerRows: 1,
        rows: [{ cells: [text('Header'), text('Value')] }, { cells: [text('Item'), text('Two')] }],
      },
    },
    {
      id: 'media',
      type: 'audio',
      props: { url: 'https://example.com/audio', name: 'Recording', caption: 'Audio caption' },
    },
  ];
  const copied = await restore({
    document: {
      _id: 'archiveChild',
      workspaceId: 'oldWorkspace',
      title: 'Rich child',
      parentId: parent.documentId,
      blocks,
      status: 'approved',
      reviewedBy: 'oldReviewer',
      reviewedAt: 1,
      sourceId: 'wiki:entry',
      sourceHash: 'oldhash',
      docType: 'procedure',
      tags: ['recovery'],
      reviewDueAt: 123,
    },
    mode: 'copy',
    phase: 'content',
    ...scope,
  });
  const current = await read(copied.documentId);
  expect(current.doc).toMatchObject({
    workspaceId,
    title: 'Rich child',
    parentId: parent.documentId,
    status: 'draft',
    docType: 'procedure',
    tags: ['recovery'],
    reviewDueAt: 123,
  });
  expect(current.doc.reviewedBy).toBeUndefined();
  expect(current.doc.reviewedAt).toBeUndefined();
  expect(current.doc.sourceId).toBeUndefined();
  expect(current.doc.restoreProvenance).toMatchObject({
    documentId: 'archiveChild',
    workspaceId: 'oldWorkspace',
    sourceId: 'wiki:entry',
    sourceHash: 'oldhash',
  });
  expect(current.blocks).toEqual(documentBlocks(blocksNode(blocks)));
  expect(current).toMatchObject({ revision: copied.revision, baseVersion: copied.baseVersion });
  const revisions = await owner.query(api.docs.revisions, { docId: copied.documentId });
  expect(revisions).toHaveLength(1);
  expect(revisions[0].blocks).toEqual(current.blocks);
  await expect(
    restore({
      document: { _id: 'orphan', title: 'Orphan', parentId: 'missingParent', markdown: 'Missing parent' },
      mode: 'copy',
      phase: 'content',
      ...scope,
    }),
  ).rejects.toThrow(/restore document/);
});

test('links remap full workspace/project paths, parent and successor while preserving text and rich block IDs', async () => {
  const { restore, read, workspaceId, projectId, owner } = await world();
  const parent = await restore({
    document: { _id: 'oldParent', title: 'Parent', markdown: 'Parent' },
    mode: 'copy',
    phase: 'content',
    ...scope,
  });
  const next = await restore({
    document: { _id: 'oldNext', title: 'Next', markdown: 'Next' },
    mode: 'copy',
    phase: 'content',
    ...scope,
  });
  const oldUrl = '/w/oldWorkspace/p/oldProject/docs/oldNext?tab=history#note';
  const source = {
    _id: 'oldChild',
    title: 'Child',
    parentId: 'oldParent',
    supersededBy: 'oldNext',
    sourceUrl: `${publicOrigin()}/docs/oldNext#source`,
    links: [{ id: 'oldNext' }],
    blocks: [
      {
        id: 'plain',
        type: 'paragraph',
        content: [...text(`Keep literal ${oldUrl}`), { type: 'link', href: oldUrl, content: text('Read next') }],
      },
      {
        id: 'tableLink',
        type: 'table',
        content: {
          type: 'tableContent',
          rows: [{ cells: [[{ type: 'link', href: 'atlas://doc/oldNext', content: text('Next') }]] }],
        },
      },
    ],
  };
  const child = await restore({
    document: { ...source, parentId: parent.documentId },
    mode: 'copy',
    phase: 'content',
    ...scope,
  });
  const idMap = { oldParent: parent.documentId, oldNext: next.documentId, oldChild: child.documentId };
  await restore({
    document: source,
    mode: 'copy',
    phase: 'links',
    ...scope,
    idMap,
    expectedRevision: child.revision,
    baseVersion: child.baseVersion,
  });
  const current = await read(child.documentId);
  expect(current.doc).toMatchObject({
    parentId: parent.documentId, supersededBy: next.documentId, status: 'draft',
    sourceUrl: `/w/${workspaceId}/p/${projectId}/docs/${next.documentId}#source`,
  });
  expect(current.blocks).toMatchObject([
    {
      id: 'plain',
      content: [
        { text: `Keep literal ${oldUrl}` },
        { type: 'link', href: `/w/${workspaceId}/p/${projectId}/docs/${next.documentId}?tab=history#note` },
      ],
    },
    { id: 'tableLink', content: { rows: [{ cells: [{ content: [{ href: `atlas://doc/${next.documentId}` }] }] }] } },
  ]);
  const details = await owner.query(api.knowledge.details, { docId: child.documentId });
  expect(details?.links.map((link) => link._id)).toContain(next.documentId);
});

test('missing mappings and stale links guards leave accepted content and hierarchy untouched', async () => {
  const { restore, read, owner } = await world();
  const source = {
    _id: 'oldPage',
    title: 'Page',
    blocks: [
      { id: 'link', type: 'paragraph', content: [{ type: 'link', href: '/docs/oldOther', content: text('Other') }] },
    ],
  };
  const copied = await restore({ document: source, mode: 'copy', phase: 'content', ...scope });
  const before = await read(copied.documentId);
  await expect(
    restore({
      document: source,
      mode: 'copy',
      phase: 'links',
      idMap: { oldPage: copied.documentId },
      expectedRevision: copied.revision,
      ...scope,
    }),
  ).rejects.toThrow(/Missing document mapping/);
  expect(await read(copied.documentId)).toMatchObject({
    revision: before.revision,
    baseVersion: before.baseVersion,
    blocks: before.blocks,
  });
  const edited = await owner.action(internal.docsNode.writeDocument, {
    docId: copied.documentId,
    markdown: 'Later human edit',
    expectedRevision: before.revision,
  });
  await expect(
    restore({
      document: source,
      mode: 'copy',
      phase: 'links',
      idMap: { oldPage: copied.documentId, oldOther: copied.documentId },
      expectedRevision: copied.revision,
      baseVersion: copied.baseVersion,
      ...scope,
    }),
  ).rejects.toThrow(/Document changed/);
  expect(await read(copied.documentId)).toMatchObject({ revision: edited.revision, blocks: edited.blocks });
});

test('update requires a current guard and selected scope; final commits recheck key revocation', async () => {
  const { t, owner, restore, create, read, keyId, caller, projectId } = await world();
  const id = await create('Existing');
  const before = await read(id);
  const document = { ...before.doc, blocks: [{ id: 'replacement', type: 'paragraph', content: text('Restored') }] };
  await expect(restore({ document, mode: 'update', phase: 'content', ...scope })).rejects.toThrow(
    /requires expectedRevision/,
  );
  const otherFolder = await owner.mutation(api.folders.create, { projectId, name: 'Elsewhere' });
  await expect(
    restore({
      document,
      mode: 'update',
      phase: 'content',
      expectedRevision: before.revision,
      project: scope.project,
      folder: otherFolder,
    }),
  ).rejects.toThrow(/outside the selected/);
  const prepared = await owner.action(internal.docsNode.prepareDocument, { blocks: document.blocks });
  await t.mutation(internal.knowledgeRestore.authorize, {
    ...caller,
    document,
    mode: 'update',
    phase: 'content',
    expectedRevision: before.revision,
    ...scope,
  });
  await owner.mutation(api.keys.revoke, { keyId });
  await expect(
    t.mutation(internal.knowledgeRestore.commit, {
      ...caller,
      document,
      mode: 'update',
      phase: 'content',
      expectedRevision: before.revision,
      ...scope,
      content: prepared.content,
    }),
  ).rejects.toThrow(/key|device|revoked/i);
  expect(await read(id)).toMatchObject({ revision: before.revision, blocks: before.blocks });
});

test('archive replacement rolls back when metadata changes during preparation', async () => {
  const { t, owner, caller, create, read } = await world();
  const docId = await create('Live');
  const before = await read(docId);
  const request = {
    ...caller,
    ...scope,
    document: { _id: docId, title: 'Archive', markdown: 'Restored body', tags: ['archive'] },
    mode: 'update' as const,
    phase: 'content' as const,
    expectedRevision: before.revision,
  };
  const expectedMetadataVersion = await t.mutation(internal.knowledgeRestore.authorize, request);
  await owner.mutation(api.knowledge.updateMetadata, { docId, tags: ['live'] });
  const prepared = await owner.action(internal.docsNode.prepareDocument, { markdown: request.document.markdown });
  await expect(t.mutation(internal.knowledgeRestore.commit, {
    ...request, content: prepared.content, expectedMetadataVersion: expectedMetadataVersion ?? undefined,
  })).rejects.toThrow(/These details changed/);
  expect(await read(docId)).toMatchObject({ revision: before.revision, doc: { title: 'Live', tags: ['live'], metadataVersion: 1 } });
});

test.each([{ title: 'Renamed' }, { icon: '★' }])('archive replacement preserves a concurrent page editor change %j', async (edit) => {
  const { t, owner, caller, create, read } = await world();
  const docId = await create('Live');
  const before = await read(docId);
  const request = {
    ...caller, ...scope,
    document: { _id: docId, title: 'Archive', icon: '○', markdown: 'Restored body' },
    mode: 'update' as const, phase: 'content' as const, expectedRevision: before.revision,
  };
  const expectedMetadataVersion = await t.mutation(internal.knowledgeRestore.authorize, request);
  await owner.mutation(api.docs.update, { docId, ...edit });
  const prepared = await owner.action(internal.docsNode.prepareDocument, { markdown: request.document.markdown });
  await expect(t.mutation(internal.knowledgeRestore.commit, {
    ...request, content: prepared.content, expectedMetadataVersion: expectedMetadataVersion ?? undefined,
  })).rejects.toThrow(/These details changed/);
  expect(await read(docId)).toMatchObject({ revision: before.revision, doc: { ...edit, metadataVersion: 1 } });
});

test('archive replacement preserves a concurrent row page rename', async () => {
  const { t, owner, caller, workspaceId, projectId, folderId, read } = await world();
  const databaseId = await owner.mutation(api.databases.create, { workspaceId, projectId, folderId, name: 'Rows' });
  const { ids: [rowId] } = await owner.mutation(api.databases.rowsAdd, { databaseId, rows: [{ title: 'Before' }] });
  const docId = await owner.mutation(api.databases.ensurePage, { databaseId, rowId });
  const request = {
    ...caller, ...scope,
    document: { _id: docId, title: 'Archive', markdown: 'Restored body' },
    mode: 'update' as const, phase: 'content' as const, expectedRevision: (await read(docId)).revision,
  };
  const expectedMetadataVersion = await t.mutation(internal.knowledgeRestore.authorize, request);
  await owner.mutation(api.docs.update, { docId, title: 'Renamed row' });
  const prepared = await owner.action(internal.docsNode.prepareDocument, { markdown: request.document.markdown });
  await expect(t.mutation(internal.knowledgeRestore.commit, {
    ...request, content: prepared.content, expectedMetadataVersion: expectedMetadataVersion ?? undefined,
  })).rejects.toThrow(/These details changed/);
  expect(await read(docId)).toMatchObject({ revision: request.expectedRevision, doc: { title: 'Renamed row', metadataVersion: 1 } });
});

test('guarded updates replace accepted live content and clear approval and import baselines', async () => {
  const { t, restore, read, create } = await world();
  const id = await create('Existing');
  await t.run((ctx) =>
    ctx.db.patch('docs', id, {
      status: 'approved',
      reviewedAt: 1,
      sourceId: 'wiki:existing',
      metadataVersion: 3,
      sourceHash: 'sourceHash',
      sourceRevision: 1,
      sourceBaseVersion: 1,
    }),
  );
  const before = await read(id);
  const document = {
    ...before.doc,
    title: 'Restored title',
    blocks: [{ id: 'restored', type: 'paragraph', content: text('Archive version') }],
  };
  const written = await restore({
    document,
    mode: 'update',
    phase: 'content',
    expectedRevision: before.revision,
    baseVersion: before.baseVersion,
    ...scope,
  });
  const current = await read(id);
  expect(written.documentId).toBe(id);
  expect(current).toMatchObject({
    revision: written.revision,
    baseVersion: written.baseVersion,
    markdown: 'Archive version\n',
  });
  expect(current.doc).toMatchObject({
    title: 'Restored title',
    status: 'draft',
    sourceId: 'wiki:existing',
    metadataVersion: 4,
    createdBy: before.doc.createdBy,
  });
  expect(current.doc.reviewedAt).toBeUndefined();
  expect(current.doc.sourceHash).toBeUndefined();
  expect(current.doc.sourceRevision).toBeUndefined();
  expect(current.doc.sourceBaseVersion).toBeUndefined();
  expect(current.doc.restoreProvenance).toMatchObject({
    documentId: id,
    sourceId: 'wiki:existing',
    sourceHash: 'sourceHash',
  });
  await expect(
    restore({
      document,
      mode: 'update',
      phase: 'content',
      expectedRevision: before.revision,
      baseVersion: before.baseVersion,
      ...scope,
    }),
  ).rejects.toThrow(/Document changed/);
  expect((await read(id)).revision).toBe(written.revision);
});

test('restoration refuses OAuth callers and documents from another current workspace', async () => {
  const { t, owner, caller, restore, read } = await world();
  const source = { _id: 'archived', title: 'Page', markdown: 'Content' };
  await expect(
    t.action(internal.knowledgeRestore.call, {
      ...caller,
      mcpTokenHash: 'oauth',
      document: source,
      mode: 'copy',
      phase: 'content',
    }),
  ).rejects.toThrow(/local device/);
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Elsewhere' });
  const foreign = await owner.mutation(api.docs.create, { workspaceId, title: 'Foreign' });
  await t.finishAllScheduledFunctions(() => {});
  const original = await read(foreign);
  await expect(
    restore({ document: original.doc, mode: 'update', phase: 'content', expectedRevision: original.revision }),
  ).rejects.toThrow(/No such restore document/);
  expect((await read(foreign)).revision).toBe(original.revision);
});

test('attachment mapping requires exclusive ownership by the current target and a matching object URL', async () => {
  const { t, restore, read, create, workspaceId, owner } = await world();
  const oldUrl = `${publicOrigin()}/api/storage/oldBlob`;
  const source = {
    _id: 'oldMediaPage',
    title: 'Media',
    archived: true,
    attachments: [{ storageId: 'oldStorage', size: 3, contentType: 'image/png', url: oldUrl }],
    blocks: [
      { id: 'image', type: 'image', props: { url: oldUrl, caption: `Literal ${oldUrl}` } },
      {
        id: 'download',
        type: 'paragraph',
        content: [{ type: 'link', href: 'atlas://file/%6FldStorage', content: text('Download') }],
      },
    ],
  };
  const target = await restore({ document: source, mode: 'copy', phase: 'content', ...scope });
  expect((await read(target.documentId)).doc.archived).toBe(false);
  const other = await create('Other page');
  const storageId = await t.withEngine(() => recordUpload({ path: 'restored-image', store: 'postgres', key: 'restored-image', workspaceId, owner: 'unused-owner', size: 3, contentType: 'image/png', sha256: 'ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0=' }));
  const member = (await owner.query(api.members.list, { workspaceId })).find((m) => m.member.name === 'Rohit')!.member
    ._id;
  const mediaId = await t.run((ctx) =>
    ctx.db.insert('docMedia', {
      workspaceId,
      docId: other,
      storageId: storageId as Id<'_storage'>,
      createdBy: member,
      name: 'image.png',
      size: 3,
      contentType: 'image/png',
    }),
  );
  const validUrl = `http://localhost:5173/api/storage/restored-image?storageId=${storageId}`;
  const links = {
    document: source,
    mode: 'copy',
    phase: 'links',
    ...scope,
    idMap: { oldMediaPage: target.documentId },
    expectedRevision: target.revision,
    baseVersion: target.baseVersion,
  };
  await expect(restore({ ...links, storageMap: {} })).rejects.toThrow(/Missing attachment mapping/);
  await expect(restore({ ...links, storageMap: { oldStorage: { storageId, url: validUrl } } })).rejects.toThrow(
    /does not belong/,
  );
  await t.run((ctx) => ctx.db.patch('docMedia', mediaId, { docId: target.documentId }));
  await expect(
    restore({ ...links, storageMap: { oldStorage: { storageId, url: 'https://example.com/unrelated' } } }),
  ).rejects.toThrow(/does not address/);
  const mapped = { ...links, storageMap: { oldStorage: { storageId, url: validUrl } } };
  await t.run((ctx) => ctx.db.patch('docMedia', mediaId, { removedAt: Date.now() }));
  await expect(restore(mapped)).rejects.toThrow(/does not belong/);
  await t.run((ctx) => ctx.db.patch('docMedia', mediaId, { removedAt: undefined }));
  await expect(restore({
    ...mapped,
    document: { ...source, attachments: [{ ...source.attachments[0], sha256: '00'.repeat(32) }] },
  })).rejects.toThrow(/metadata differs/);
  const restored = await restore(mapped);
  // Restored content keeps the stable file reference, never the uploader's short-lived link.
  expect((await read(target.documentId)).blocks).toMatchObject([
    { id: 'image', props: { url: `atlas://file/${storageId}`, caption: `Literal ${oldUrl}` } },
    { id: 'download', content: [{ href: `atlas://file/${storageId}` }] },
  ]);
  expect(restored.revision).toBeGreaterThan(target.revision);
  expect((await read(target.documentId)).doc.archived).toBe(true);
  const exported = await owner.action(api.knowledge.exportPage, { docId: target.documentId });
  expect(exported.doc.archived).toBe(true);
  expect(exported.attachments).toMatchObject([{ storageId, docId: target.documentId }]);
});

test.each(['blocks', 'markdown'] as const)('content and revisions hide source attachment capabilities from %s', async (format) => {
  const { t, owner, read, create, restore, workspaceId } = await world();
  const sourcePage = await create('Source attachment');
  const sourceId = await t.withEngine(() => recordUpload({
    path: 'source-file', key: 'source-file', store: 'postgres', workspaceId, owner: 'unused-owner',
    size: 3, contentType: 'image/png', sha256: 'ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0=',
  })) as Id<'_storage'>;
  const member = (await owner.query(api.members.list, { workspaceId })).find((m) => m.member.name === 'Rohit')!.member._id;
  await t.run((ctx) => ctx.db.insert('docMedia', {
    workspaceId, docId: sourcePage, storageId: sourceId, createdBy: member,
    name: 'source.png', size: 3, contentType: 'image/png',
  }));
  const encoded = `%${sourceId.charCodeAt(0).toString(16)}${sourceId.slice(1)}`;
  const original = `atlas://file/${encoded}`;
  const content = format === 'blocks' ? {
    blocks: [{ type: 'image', props: { url: original, caption: 'Source image' } }],
  } : { markdown: `[Source image](${original})` };
  const document = {
    _id: sourcePage, title: 'Restored attachment', ...content,
    attachments: [{
      storageId: sourceId, size: 3, contentType: 'image/png', sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    }],
  };
  const copied = await restore({ document, mode: 'copy', phase: 'content', ...scope });
  const current = await read(copied.documentId);
  const history = await owner.query(api.docs.revisions, { docId: copied.documentId });
  expect(current.markdown).toContain('#attachment-unavailable');
  expect(JSON.stringify([current.blocks, history])).not.toContain(original);
  await owner.mutation(api.filesAccess.detach, { docId: sourcePage, storageId: sourceId });
  expect(await t.run((ctx) => ctx.db.system.get('_storage', sourceId))).toBeNull();
  expect((await read(copied.documentId)).blocks).toEqual(current.blocks);
});

test('line terminators in managed URLs still require a destination mapping', async () => {
  const { read, restore } = await world();
  for (const [href, placeholder, message] of [
    ['/docs/oldOther?x\ry', '#document-unavailable', 'Missing document mapping for oldOther'],
    ['atlas://doc/oldOther#a\u2028b', '#document-unavailable', 'Missing document mapping for oldOther'],
    ['atlas://file/oldFile?\u2029', '#attachment-unavailable', 'Missing attachment mapping for oldFile'],
  ]) {
    const document = {
      _id: 'oldPage', title: 'Managed URL',
      blocks: [{ id: 'link', type: 'paragraph', content: [{ type: 'link', href, content: text('Other') }] }],
    };
    const copied = await restore({ document, mode: 'copy', phase: 'content', ...scope });
    const before = await read(copied.documentId);
    expect(before.markdown).toContain(placeholder);
    await expect(restore({
      document, mode: 'copy', phase: 'links', ...scope,
      idMap: { oldPage: copied.documentId }, expectedRevision: copied.revision,
    })).rejects.toThrow(message);
    expect((await read(copied.documentId)).blocks).toEqual(before.blocks);
  }
});


test('Links checks the destination claim before reading any storage metadata', async () => {
  const { t, create, workspaceId } = await world();
  const target = await create('Target');
  const storageId = await t.withEngine(() => recordUpload({
    path: 'unclaimed', store: 'postgres', key: 'unclaimed', workspaceId, owner: 'unused',
    size: 3, contentType: 'image/png', sha256: 'ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0=',
  }));
  const read = vi.fn(() => { throw new Error('unexpected storage read'); });
  await t.run(async (ctx) => {
    const db = { ...ctx.db, system: { ...ctx.db.system, get: read } };
    const id = db.system.normalizeId('_storage', storageId);
    expect(id).not.toBeNull();
    await expect(restoredAttachmentMetadata({ ...ctx, db }, id, target, workspaceId)).rejects.toMatchObject({
      data: { code: 'forbidden', message: 'Mapped attachment does not belong to the restored document' },
    });
  });
  expect(read).not.toHaveBeenCalled();
});

test('Content replaces normalized storage and page destinations in the saved revision', async () => {
  const { owner, read, restore } = await world();
  const document = {
    _id: 'copy',
    title: 'Managed references',
    markdown: '[Attachment](/api/%2e/storage/blob?%73torageId=sourceFile) [Page](/w/old/DoCs/sourceDoc) [Docs](/w/old/docs/)',
  };
  const copied = await restore({ document, mode: 'copy', phase: 'content', ...scope });
  const live = await read(copied.documentId);
  const revisions = await owner.query(api.docs.revisions, { docId: copied.documentId });
  for (const payload of [live.blocks, revisions[0].blocks]) {
    const saved = JSON.stringify(payload);
    expect(saved).toContain('#attachment-unavailable');
    expect(saved).toContain('#document-unavailable');
    expect(saved).toContain('/w/old/docs/');
    expect(saved).not.toMatch(/sourceFile|sourceDoc/);
  }
});

test('Links resolves document mappings in the order of the saved blocks', async () => {
  const { t, restore, create } = await world();
  const inaccessible = await create('Inaccessible');
  await t.run((ctx) => ctx.db.patch('docs', inaccessible, { archived: true }));
  const document = {
    _id: 'copy',
    title: 'Link order',
    markdown: '[First](atlas://doc/first) [Second](atlas://doc/second)',
  };
  const copied = await restore({ document, mode: 'copy', phase: 'content', ...scope });
  await expect(restore({
    document,
    mode: 'copy',
    phase: 'links',
    expectedRevision: copied.revision,
    idMap: { copy: copied.documentId, first: inaccessible },
    ...scope,
  })).rejects.toMatchObject({ data: { code: 'not_found', message: 'No such restore document' } });
});

test('Links can resolve an archived page copied from the same archive', async () => {
  const { read, restore } = await world();
  const first = { _id: 'first', workspaceId: 'old', title: 'Archived page', markdown: 'First', archived: true };
  const second = { _id: 'second', workspaceId: 'old', title: 'Linking page', markdown: '[First](atlas://doc/first)' };
  const a = await restore({ document: first, mode: 'copy', phase: 'content', ...scope });
  const b = await restore({ document: second, mode: 'copy', phase: 'content', ...scope });
  const idMap = { first: a.documentId, second: b.documentId };
  await restore({ document: first, mode: 'copy', phase: 'links', expectedRevision: a.revision, idMap, ...scope });
  await restore({ document: second, mode: 'copy', phase: 'links', expectedRevision: b.revision, idMap, ...scope });
  expect((await read(b.documentId)).markdown).toContain(a.documentId);
});
