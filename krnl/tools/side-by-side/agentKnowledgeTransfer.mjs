/* knowledgeTransport.ts device knowledge_import/knowledge_export, using one owned project/key
   and a unique agent name. Fewer than ten pages and limit10 keep the real active-to-archived
   nextCursor comparable, without a new opaque-cursor normaliser. Small keyset pages, final
   caller/rollback races, "too many links" and exports with attachments use Rust tests: a stored
   file cannot be made alike on both sides (filesAccess.mjs says why). OAuth/cloud callers,
   kept-file activation and full CLI recovery are excluded. */
import { agent, m } from './lib.mjs';

const rich = (action, args, keep) => agent(action, (s) => ({
  key: s.ktKey.key, agent: 'knowledge-transfer@rog', args: args(s),
}), keep, (value) => value.result);
const source = (s) => ({
  project: s.ktProject, folder: s.ktFolder, sourceId: 'device-transfer:source',
  sourceHash: 'v1', title: 'Imported device source', markdown: '# Imported device source\n\nFirst source',
});
const changed = (s) => ({ ...source(s), sourceHash: 'v2', markdown: 'Second source' });
const exportArgs = (s) => ({ project: s.ktProject, limit: 10 });

export default [
  m('projects:create', (s) => ({ workspaceId: s.ws, name: 'Device knowledge transfer' }), 'ktProject'),
  m('folders:create', (s) => ({ projectId: s.ktProject, name: 'Transfer scope' }), 'ktFolder'),
  m('keys:create', (s) => ({ workspaceId: s.ws, label: 'Device knowledge transfer' }), 'ktKey'),
  rich('knowledge_import', source, 'ktImported'),
  rich('knowledge_import', source, 'ktRepeated'),
  rich('doc_read', (s) => ({ id: s.ktImported.id }), 'ktRead'),
  rich('doc_write', (s) => ({ id: s.ktImported.id, markdown: 'Manual edit', expectedRevision: s.ktImported.revision }), 'ktManual'),
  rich('knowledge_import', source),
  rich('knowledge_import', changed),
  rich('knowledge_import', (s) => ({ ...changed(s), expectedRevision: s.ktImported.revision, baseVersion: s.ktImported.baseVersion })),
  rich('knowledge_import', (s) => ({ ...changed(s), expectedRevision: s.ktManual.revision, baseVersion: s.ktManual.baseVersion }), 'ktAccepted'),
  rich('doc_read', (s) => ({ id: s.ktAccepted.id, format: 'blocks' }), 'ktCurrent'),
  rich('knowledge_import', (s) => ({ ...source(s), sourceId: 'device-transfer:archived', title: 'Archived device source', markdown: 'Archived source' }), 'ktArchived'),
  m('docs:update', (s) => ({ docId: s.ktArchived.id, archived: true })),
  rich('knowledge_import', (s) => ({ project: s.ktProject, sourceId: 'device-transfer:unfiled', sourceHash: 'v1', title: 'Unfiled device source', blocks: [{ id: 'transferbody', type: 'paragraph', content: [{ type: 'text', text: 'Unfiled source', styles: {} }] }] }), 'ktUnfiled'),
  rich('knowledge_export', exportArgs, 'ktActive'),
  rich('knowledge_export', (s) => ({ ...exportArgs(s), cursor: s.ktActive.nextCursor }), 'ktArchive'),
  rich('knowledge_export', (s) => ({ ...exportArgs(s), folder: s.ktFolder }), 'ktFolderActive'),
  rich('knowledge_export', (s) => ({ ...exportArgs(s), folder: s.ktFolder, cursor: s.ktFolderActive.nextCursor }), 'ktFolderArchive'),
  rich('knowledge_export', (s) => ({ ...exportArgs(s), limit: 50 })),
  rich('knowledge_export', (s) => ({ ...exportArgs(s), workspaceId: s.ws2 })),
  rich('knowledge_import', (s) => ({ ...source(s), workspaceId: s.ws2 })),
  rich('knowledge_export', (s) => ({ ...exportArgs(s), cursor: 'broken' })),
  rich('knowledge_export', (s) => ({ ...exportArgs(s), cursor: '{"version":2,"stage":0,"cursor":null}' })),
  rich('knowledge_export', (s) => ({ ...exportArgs(s), limit: 0 })),
  rich('knowledge_export', (s) => ({ ...exportArgs(s), limit: 1.5 })),
  rich('knowledge_import', (s) => ({ ...source(s), sourceId: '' })),
  rich('knowledge_import', (s) => ({ ...source(s), sourceHash: ' ' })),
  rich('knowledge_import', (s) => ({ ...source(s), blocks: [] })),
  rich('knowledge_import', (s) => ({ ...source(s), expectedRevision: -1 })),
  rich('knowledge_import', (s) => ({ ...source(s), sourceId: 'device-transfer:gone', expectedRevision: 0 })),
  rich('knowledge_import', (s) => ({ ...source(s), title: '  ' })),
  rich('knowledge_import', (s) => ({ ...source(s), blocks: 'Not blocks' })),
  rich('knowledge_import', (s) => ({ ...source(s), sourceUrl: 'x'.repeat(4001) })),
  rich('knowledge_import', (s) => ({ ...source(s), sourceUrl: 3 })),
  rich('knowledge_import', (s) => ({ ...source(s), project: 'No such transfer project' })),
  rich('knowledge_import', (s) => ({ ...source(s), folder: 'No such transfer folder' })),
  rich('knowledge_export', (s) => ({ ...exportArgs(s), project: 'No such transfer project' })),
  rich('knowledge_export', (s) => ({ ...exportArgs(s), folder: 'No such transfer folder' })),
  m('keys:revoke', (s) => ({ keyId: s.ktKey.id })),
  rich('knowledge_export', exportArgs),
  rich('knowledge_import', (s) => ({ ...changed(s), expectedRevision: s.ktAccepted.revision })),
];
