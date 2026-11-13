/* knowledgeRestore.ts: internal authorize/prepare/commit reached only through the existing public
   knowledge_restore agent action. Copies, parent-first rich blocks, links, guarded updates and
   refusal order. The fixture alias is kr (runner aliases plus the random person fit 20 letters).
   OAuth provisioning, final-commit races and exclusive attachment/URL checks use local Rust
   fixtures. No upload bytes, HLC, remote-object rollback or live UI coverage is claimed here. */
import { agent, by, jobs, m, q, signIn } from './lib.mjs';

const archive = (args, keep) => agent('knowledge_restore', (s) => ({
  key: s.restoreKeyResult.key, agent: 'recovery@rog', args: { project: s.restoreProject, folder: s.restoreFolder, ...args(s) },
}), keep, (value) => value.result);
const read = (id, keep) => agent('doc_read', (s) => ({ key: s.restoreKeyResult.key, agent: 'recovery@rog', args: { id: id(s), format: 'blocks' } }), keep);
const body = (id, words) => [{ id, type: 'paragraph', content: [{ type: 'text', text: words, styles: {} }] }];
const source = { _id: 'archivePage', title: 'Archive page', blocks: body('archivebody', 'Archived text'), status: 'approved', sourceHash: 'old-hash' };
const replacement = (s) => ({ document: { ...source, title: 'Restored title', blocks: body('replacement', 'Replacement text') }, mode: 'update', phase: 'content', idMap: { archivePage: s.restorePage.documentId }, expectedRevision: s.restorePage.revision, baseVersion: s.restorePage.baseVersion });
const invalidDocument = (document) => archive(() => ({ document, mode: 'copy', phase: 'content' }));

export default [
  m('projects:create', (s) => ({ workspaceId: s.ws, name: 'Archive restore' }), 'restoreProject'),
  m('folders:create', (s) => ({ projectId: s.restoreProject, name: 'Recovery' }), 'restoreFolder'),
  m('keys:create', (s) => ({ workspaceId: s.ws, label: 'Archive recovery' }), 'restoreKeyResult'),
  archive(() => ({ document: { _id: 'archiveParent', title: 'Archive parent', markdown: 'Parent' }, mode: 'copy', phase: 'content' }), 'restoreParent'),
  archive((s) => ({ document: { ...source, parentId: s.restoreParent.documentId }, mode: 'copy', phase: 'content' }), 'restorePage'),
  read((s) => s.restorePage.documentId),
  archive((s) => ({ document: { ...source, parentId: 'archiveParent', blocks: [{ id: 'archivebody', type: 'paragraph', content: [{ type: 'text', text: 'Literal /docs/archiveParent', styles: {} }, { type: 'link', href: '/w/old/p/old/docs/archiveParent?tab=history#note', content: [{ type: 'text', text: 'Parent', styles: {} }] }] }] }, mode: 'copy', phase: 'links', idMap: { archivePage: s.restorePage.documentId, archiveParent: s.restoreParent.documentId }, expectedRevision: s.restorePage.revision, baseVersion: s.restorePage.baseVersion }), 'restoreLinked'),
  read((s) => s.restorePage.documentId),
  // The accepted links advanced the live guards; the original guards are now stale.
  archive(replacement),
  archive((s) => ({ ...replacement(s), expectedRevision: s.restoreLinked.revision, baseVersion: s.restoreLinked.baseVersion }), 'restoreUpdated'),
  read((s) => s.restorePage.documentId),
  archive(() => ({ document: source, mode: 'update', phase: 'content' })),
  archive(() => ({ document: source, mode: 'copy', phase: 'content', expectedRevision: 0 })),
  archive(() => ({ document: source, mode: 'copy', phase: 'links', expectedRevision: 0 })),
  archive((s) => ({ document: { ...source, parentId: 'missing' }, mode: 'copy', phase: 'links', idMap: { archivePage: s.restorePage.documentId }, expectedRevision: s.restoreUpdated.revision })),
  archive((s) => ({ document: { ...source, links: [{ id: 'missing' }] }, mode: 'copy', phase: 'links', idMap: { archivePage: s.restorePage.documentId }, expectedRevision: s.restoreUpdated.revision })),
  archive((s) => ({ document: { ...source, attachments: [{ storageId: 'oldFile' }] }, mode: 'copy', phase: 'links', idMap: { archivePage: s.restorePage.documentId }, expectedRevision: s.restoreUpdated.revision })),
  archive((s) => ({ document: { ...source, attachments: [{ storageId: 'oldFile' }] }, mode: 'copy', phase: 'links', idMap: { archivePage: s.restorePage.documentId }, storageMap: { oldFile: { storageId: 'invalid', url: 'http://example.com/file' } }, expectedRevision: s.restoreUpdated.revision })),
  archive(() => ({ document: { ...source, parentId: 'missingParent' }, mode: 'copy', phase: 'content' })),
  archive(() => ({ document: source, mode: 'copy', phase: 'content', expectedRevision: -1 })),
  archive(() => ({ document: source, mode: 'copy', phase: 'content', workspaceId: 'another' })),
  invalidDocument(null), invalidDocument([]), invalidDocument({ ...source, _id: '' }),
  invalidDocument({ ...source, title: '' }), invalidDocument({ ...source, archived: 1 }),
  invalidDocument({ ...source, blocks: {} }), invalidDocument({ _id: 'old', title: 'Missing content' }),
  invalidDocument({ ...source, icon: 1 }), invalidDocument({ ...source, sourceUrl: 1 }),
  invalidDocument({ ...source, sourceHash: 1 }), invalidDocument({ ...source, restoreProvenance: null }),
  invalidDocument({ ...source, docType: 'book' }), invalidDocument({ ...source, tags: [1] }),
  invalidDocument({ ...source, tags: [' '] }), invalidDocument({ ...source, reviewDueAt: -1 }),
  invalidDocument({ ...source, links: [{ id: 1 }] }), invalidDocument({ ...source, attachments: [{ storageId: '' }] }),
  // A separate person needs only one fixture alias, kept within the runner's 20-letter limit.
  signIn('kr'),
  by('kr', m('workspaces:create', () => ({ name: 'Foreign restore' }), 'restoreForeignWorkspace')),
  by('kr', m('docs:create', (s) => ({ workspaceId: s.restoreForeignWorkspace, title: 'Foreign' }), 'restoreForeignPage')),
  jobs(),
  archive((s) => ({ document: { ...source, _id: s.restoreForeignPage }, mode: 'update', phase: 'content', expectedRevision: 0 })),
  q('knowledge:details', (s) => ({ docId: s.restorePage.documentId })),
  m('keys:revoke', (s) => ({ keyId: s.restoreKeyResult.id })),
  archive(() => ({ document: source, mode: 'copy', phase: 'content' })),
];
