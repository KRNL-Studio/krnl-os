/* knowledgeTransport.ts: existing device doc_write/doc_restore only, plus ordinary doc_read.
   Creation, rich blocks, append, current guards, selected revision restore, title heading/font
   controls and typed refusals. Final caller/permission/version races, run seals and staged caller
   rollback use Rust fixtures. OAuth, import/export, upload bytes and full recovery are excluded. */
import { agent, m, q } from './lib.mjs';

const rich = (action, args, keep) => agent(action, (s) => ({
  key: s.dwKey.key, agent: 'doc-writes@rog', args: args(s),
}), keep, (value) => value.result);
const write = (args, keep) => rich('doc_write', args, keep);
const restore = (args, keep) => rich('doc_restore', args, keep);
const read = (keep) => rich('doc_read', (s) => ({ id: s.dwMade.id, format: 'blocks' }), keep);
const body = [{ id: 'dwbody', type: 'paragraph', content: [{ type: 'text', text: 'Rich body', styles: {} }] }];

export default [
  m('projects:create', (s) => ({ workspaceId: s.ws, name: 'Device document writes' }), 'dwProject'),
  m('folders:create', (s) => ({ projectId: s.dwProject, name: 'Document writes' }), 'dwFolder'),
  m('keys:create', (s) => ({ workspaceId: s.ws, label: 'Device document writes' }), 'dwKey'),
  write((s) => ({ title: 'Device rich page', project: s.dwProject, folder: s.dwFolder, blocks: body }), 'dwMade'),
  read('dwRead'),
  write((s) => ({ id: s.dwMade.id, markdown: 'Missing guard' })),
  restore((s) => ({ id: s.dwMade.id, revision: s.dwMade.revision })),
  write((s) => ({ id: s.dwMade.id, mode: 'append', markdown: '# Device rich page\n\nAppended section' }), 'dwAppended'),
  rich('doc_read', (s) => ({ id: s.dwMade.id })),
  write((s) => ({ id: s.dwMade.id, markdown: 'Stale revision', expectedRevision: s.dwMade.revision })),
  write((s) => ({ id: s.dwMade.id, markdown: 'Stale version', baseVersion: s.dwMade.baseVersion })),
  restore((s) => ({ id: s.dwMade.id })),
  restore((s) => ({ id: s.dwMade.id, revision: 0, expectedRevision: s.dwAppended.revision })),
  restore((s) => ({ id: s.dwMade.id, revision: s.dwMade.revision, expectedRevision: s.dwAppended.revision, baseVersion: s.dwAppended.baseVersion }), 'dwRestored'),
  read('dwRestoredRead'),
  write((s) => ({ id: s.dwMade.id, markdown: '# Device rich page\n\nGuarded replacement', expectedRevision: s.dwRestored.revision }), 'dwReplaced'),
  rich('doc_read', (s) => ({ id: s.dwMade.id }), 'dwReplacedRead'),
  m('docs:update', (s) => ({ docId: s.dwMade.id, font: 'serif' })),
  q('docs:get', (s) => ({ docId: s.dwMade.id })),
  write((s) => ({ id: s.dwMade.id, mode: 'append', markdown: '**needs `reopen: true`** to claim' }), 'dwCode'),
  rich('doc_read', (s) => ({ id: s.dwMade.id })),
  q('docs:get', (s) => ({ docId: s.dwMade.id })),
  m('docs:update', (s) => ({ docId: s.dwMade.id, font: 'default' })),
  write((s) => ({ create: true, title: 'Device rich page', project: s.dwProject, markdown: '# Device rich page\n\nExplicit duplicate' }), 'dwDuplicate'),
  write((s) => ({ title: 'Device rich page', project: s.dwProject, markdown: 'Ambiguous', expectedRevision: s.dwCode.revision })),
  write((s) => ({ id: s.dwMade.id, workspaceId: 'other', markdown: 'Denied', expectedRevision: s.dwCode.revision })),
  restore((s) => ({ id: s.dwMade.id, workspaceId: 'other', revision: s.dwMade.revision, expectedRevision: s.dwCode.revision })),
  write(() => ({ create: 1 })),
  write((s) => ({ create: true, id: s.dwMade.id, title: 'Invalid', markdown: 'Denied' })),
  write(() => ({ create: true, title: ' ', markdown: 'Denied' })),
  write(() => ({ title: 'Invalid body', markdown: 'Both', blocks: [] })),
  write(() => ({ title: 'Invalid body', blocks: null })),
  write(() => ({ title: 'Invalid body' })),
  write((s) => ({ id: s.dwMade.id, markdown: 'Denied', expectedRevision: -1 })),
  write((s) => ({ id: s.dwMade.id, markdown: 'Denied', baseVersion: 1.5 })),
  write((s) => ({ id: s.dwMade.id, markdown: 'Denied', mode: 'unknown', expectedRevision: s.dwCode.revision })),
  restore((s) => ({ id: s.dwMade.id, revision: -1 })),
  write(() => ({ title: 'Invalid body', blocks: [{ type: 'paragraph', props: { dropped: true } }] })),
  write(() => ({ title: 'Invalid body', blocks: [{ type: 'paragraph', content: [{ type: 'text', text: 'needs `reopen`', styles: { bold: true, code: true } }] }] })),
  m('keys:revoke', (s) => ({ keyId: s.dwKey.id })),
  write((s) => ({ id: s.dwMade.id, markdown: 'Revoked', expectedRevision: s.dwCode.revision })),
  restore((s) => ({ id: s.dwMade.id, revision: s.dwMade.revision, expectedRevision: s.dwCode.revision })),
];
