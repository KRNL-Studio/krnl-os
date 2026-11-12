/* docs: making and filing pages, reading content and history, guarded writes and restores, changing
   presentation, archiving subpages, and who may read and write, with the refusals.
   Agent and OAuth callers, databaseView blocks, database row and template pages are left out: the
   core marks those paths as unported. Editor typing and its sync API are in prosemirror.mjs.
   Raw older local NUL-bearing live/history fixtures require SQL/Yjs seeding and are covered in Rust.
   Fresh encoded body text, decoded history cleanup and a restore of that stored history are covered here.
   Every page is read only after jobs(): docs:create schedules docsNode:seed, which each side runs
   in the background after answering, so a read before jobs() would race that side's seed (the core
   usually wins, so docs:get there already shows the seeded markdown, blocks and revision). jobs()
   waits for jobs but cannot pause them, so today's "Document is being initialized" refusal cannot
   be reached here without a race; the guarded write below is refused as stale instead. */

import { by, jobs, m, missing, NO_PROJECT, q, signIn, step } from './lib.mjs';

const NO_DOC = missing(10005);
const make = (keep, title, more = () => ({})) =>
  m('docs:create', (s) => ({ workspaceId: s.ws, title, ...more(s) }), keep);
const seeded = (...args) => [make(...args), jobs()];
const get = (page, keep, pick) => q('docs:get', (s) => ({ docId: s[page] }), keep, pick);
const list = (project, archived = false) =>
  q('docs:list', (s) => ({ workspaceId: s.ws, ...(project ? { projectId: s[project] } : {}), archived }));
const history = () => q('docs:revisions', (s) => ({ docId: s.docsPage }));
const write = (args, keep) => step('action', 'docs:write', (s) => ({ docId: s.docsPage, ...args(s) }), keep);
const restore = (args, keep) => step('action', 'docs:restore', (s) => ({ docId: s.docsPage, ...args(s) }), keep);
const change = (page, patch) => m('docs:update', (s) => ({ docId: s[page], ...patch }));
const text = (value) => [{ type: 'text', text: value, styles: {} }];
const blocks = () => [
  { id: 'docs-intro', type: 'paragraph', content: text('A structured page.') },
  { id: 'docs-heading', type: 'heading', props: { level: 2 }, content: text('Milestones') },
  { id: 'docs-check', type: 'checkListItem', props: { checked: true }, content: text('Ready to launch') },
  {
    id: 'docs-table', type: 'table',
    content: { type: 'tableContent', headerRows: 1, rows: [
      { cells: [text('Item'), text('State')] },
      { cells: [text('Launch'), text('Ready')] },
    ] },
  },
  { id: 'docs-end', type: 'paragraph', content: text('End of the page.') },
];

/** Making workspace, project, filed and child pages, and refusing invalid places. */
function creating() {
  return [
    ...seeded('docsHome', '  Workspace notes  '),
    get('docsHome'),
    // The seed wrote revision 1, so a write guarded by revision 0 is refused as stale.
    step('action', 'docs:write', (s) => ({ docId: s.docsHome, markdown: 'Not yet', expectedRevision: 0 })),
    ...seeded('docsPage', 'Project notes', (s) => ({ projectId: s.project })),
    m('folders:create', (s) => ({ projectId: s.project, name: 'Page drafts' }), 'docsFolder'),
    ...seeded('docsFiled', 'Filed page', (s) => ({ projectId: s.project, folderId: s.docsFolder })),
    ...seeded('docsChild', 'Child page', (s) => ({ projectId: s.project, parentId: s.docsFiled })),
    ...seeded('docsLong', 'A long title ' + 'x'.repeat(230)),
    ...seeded('docsBlank', '\uFEFF \t\n '),
    make(undefined, 'Wrong parent project', (s) => ({ projectId: s.project2, parentId: s.docsFiled })),
    make(undefined, 'Missing project', () => ({ projectId: NO_PROJECT })),
    make(undefined, 'Folder without a project', (s) => ({ folderId: s.docsFolder })),
    make(undefined, 'Missing parent', (s) => ({ projectId: s.project, parentId: NO_DOC })),
    make(undefined, 'Project in another workspace', (s) => ({ projectId: s.away })),
  ];
}

/** Stored content, project and archive lists, revision snapshots and mention choices. */
function reading() {
  return [
    get('docsHome'),
    get('docsPage', 'docsMeta', (v) => v.doc),
    get('docsFiled'),
    get('docsChild'),
    get('docsLong'),
    get('docsBlank'),
    list(),
    list('project'),
    list(undefined, true),
    list('project', true),
    history(),
    q('docs:revision', (s) => ({ docId: s.docsPage, revision: s.docsMeta.revision }), 'docsCreatedRevision', (v) => v.revision),
    q('docs:revision', (s) => ({ docId: s.docsPage, revision: 999999 })),
    q('docs:mentionable', (s) => ({ docId: s.docsPage })),
    q('docs:get', () => ({ docId: NO_DOC })),
    q('docs:mentionable', () => ({ docId: NO_DOC })),
    q('docs:revisions', () => ({ docId: NO_DOC })),
    q('docs:revision', () => ({ docId: NO_DOC, revision: 1 })),
  ];
}

/** Replacements, appends, rich blocks, stale guards and restoring the first checkpoint. */
function writing() {
  return [
    write((s) => ({ markdown: '# Draft\n\nFirst paragraph.\n', expectedRevision: s.docsMeta.revision }), 'docsVersion'),
    write(() => ({ markdown: 'Appended without a guard.', mode: 'append' }), 'docsVersion'),
    // docs:get supplies a revision; only a write answer here supplies the live baseVersion.
    write((s) => ({ blocks: blocks(), baseVersion: s.docsVersion.baseVersion, reason: 'structured write' }), 'docsVersion'),
    get('docsPage'),
    history(),
    write((s) => ({ markdown: 'Replacement by revision.', mode: 'replace', expectedRevision: s.docsVersion.revision }), 'docsVersion'),
    write((s) => ({ markdown: 'Replacement by version.', baseVersion: s.docsVersion.baseVersion }), 'docsVersion'),
    write((s) => ({ markdown: 'Stale revision.', expectedRevision: s.docsMeta.revision })),
    write((s) => ({ markdown: 'Stale version.', baseVersion: s.docsVersion.baseVersion - 1 })),
    write(() => ({ markdown: 'Unguarded replacement.' })),
    write(() => ({ markdown: 'Both inputs.', blocks: [], mode: 'append' })),
    write(() => ({ mode: 'append' })),
    ...[-1, 0.5].map((revision) => write(() => ({ markdown: 'Invalid guard.', expectedRevision: revision }))),
    // Edit snapshots join a session. The created checkpoint remains available for an earlier restore.
    restore((s) => ({ revision: s.docsCreatedRevision, expectedRevision: s.docsVersion.revision }), 'docsVersion'),
    get('docsPage'),
    history(),
    q('docs:revision', (s) => ({ docId: s.docsPage, revision: s.docsCreatedRevision })),
    q('docs:revision', (s) => ({ docId: s.docsPage, revision: s.docsVersion.revision })),
    restore((s) => ({ revision: 999999, expectedRevision: s.docsVersion.revision })),
    restore((s) => ({ revision: s.docsCreatedRevision })),
    // JSON-encoded bodies retain fresh NUL text; decoded history fields use ordinary hosted cleanup.
    write((s) => ({
      blocks: [{ id: 'docs-fresh-encoded', type: 'paragraph', content: text('Fresh\0body literal\\u0000') }],
      expectedRevision: s.docsVersion.revision,
    }), 'docsVersion'),
    q('docs:revision', (s) => ({ docId: s.docsPage, revision: s.docsVersion.revision })),
    history(),
    restore((s) => ({ revision: s.docsVersion.revision, expectedRevision: s.docsVersion.revision }), 'docsVersion'),
    get('docsPage'),
  ];
}

/** Titles, icons and fonts, then subpages archived with their parent or restored on their own. */
function changing() {
  return [
    change('docsPage', { title: '  Renamed page  ' }),
    get('docsPage'),
    change('docsPage', { title: ' \t\n ' }),
    get('docsPage'),
    change('docsPage', { icon: '📄' }),
    get('docsPage'),
    change('docsPage', { icon: 'x'.repeat(33) }),
    change('docsPage', { icon: null }),
    get('docsPage'),
    change('docsPage', { font: 'serif' }),
    get('docsPage'),
    change('docsPage', { font: 'default' }),
    get('docsPage'),
    change('docsFiled', { archived: true }),
    get('docsFiled'),
    get('docsChild'),
    list('project', true),
    change('docsFiled', { archived: false }),
    get('docsFiled'),
    get('docsChild'),
    list('project'),
    change('docsFiled', { archived: true }),
    change('docsChild', { archived: false }),
    get('docsFiled'),
    get('docsChild'),
    list('project', true),
    change('docsFiled', { archived: false }),
    get('docsFiled'),
    get('docsChild'),
    list('project', true),
    m('docs:update', () => ({ docId: NO_DOC, title: 'Missing' })),
    m('docs:update', () => ({ docId: NO_DOC, icon: null, font: 'default', archived: true })),
  ];
}

/** Another member may read and write; someone in no workspace reaches none of it. */
function others() {
  return [
    m('rooms:createCode', (s) => ({ workspaceId: s.ws }), 'docsCode', (v) => v.display),
    signIn('dmem'),
    by('dmem', m('rooms:enter', (s) => ({ code: s.docsCode }))),
    by('dmem', get('docsPage')),
    by('dmem', list('project')),
    by('dmem', history()),
    by('dmem', q('docs:mentionable', (s) => ({ docId: s.docsPage }))),
    by('dmem', write(() => ({ markdown: 'Written by another member.', mode: 'append' }))),
    get('docsPage'),
    history(),
    q('docs:mentionable', (s) => ({ docId: s.docsPage })),
    signIn('dout'),
    by('dout', get('docsPage')),
    by('dout', list()),
    by('dout', list('project')),
    by('dout', q('docs:mentionable', (s) => ({ docId: s.docsPage }))),
    by('dout', history()),
    by('dout', write(() => ({ markdown: 'An outsider cannot write.', mode: 'append' }))),
  ];
}

export default [...creating(), ...reading(), ...writing(), ...changing(), ...others()];
