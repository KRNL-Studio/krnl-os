// TS: databaseTemplates.ts: saving, listing, configuring, copying, using and removing templates.
import { m, q } from './lib.mjs';

export default [
  m('databases:create', (s) => ({
    workspaceId: s.ws,
    name: 'Template leads',
    properties: [
      { id: 'title', name: 'Name', type: 'title' },
      { id: 'text', name: 'Notes', type: 'text' },
    ],
  }), 'templateDatabase'),
  m('databaseTemplates:save', (s) => ({
    databaseId: s.templateDatabase, name: 'Inbound', values: { title: 'New lead', text: 'Call' },
  }), 'inboundTemplate'),
  q('databaseTemplates:list', (s) => ({ databaseId: s.templateDatabase })),
  m('databaseTemplates:configure', (s) => ({ databaseId: s.templateDatabase, defaultId: s.inboundTemplate })),
  m('databaseTemplates:duplicate', (s) => ({ databaseId: s.templateDatabase, templateId: s.inboundTemplate }), 'copiedTemplate'),
  m('databases:rowsAdd', (s) => ({
    databaseId: s.templateDatabase, batchId: 'template-row', rows: [{ text: 'Override' }],
  }), 'templateAdded'),
  q('databases:row', (s) => ({ databaseId: s.templateDatabase, rowId: s.templateAdded.ids[0] })),
  m('databaseTemplates:remove', (s) => ({ databaseId: s.templateDatabase, templateId: s.inboundTemplate })),
  m('databaseTemplates:remove', (s) => ({ databaseId: s.templateDatabase, templateId: s.copiedTemplate })),
  q('databaseTemplates:list', (s) => ({ databaseId: s.templateDatabase })),
];
