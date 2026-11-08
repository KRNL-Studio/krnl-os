/* knowledge: search across pages, chat and issues, and the library's list, with their cursors and
   refusals, and someone in no workspace reaching neither.
   The pages are in a project of their own, so nothing another script files is listed with them, and
   every search uses words only this script writes. Each page's blocks have ids the script gives.
   Then a page's life in the library: source imports and their refusals, export, details,
   metadata and review status, revisions and moves, in a project of their own made after every
   search above, so no earlier call lists those pages.
   Boards are left out: the core has no boards table yet (T7). The agent API's knowledge actions
   (knowledge_search, knowledge_fetch, docs_page, docs, doc_read, doc_details, doc_revisions,
   doc_metadata, doc_move) are not wired into the core's agent API yet, so they are not called here. */

import { by, jobs, m, missing, NO_PROJECT, q, signIn, step } from './lib.mjs';

const NO_WORKSPACE = missing(10017);
const text = (value) => [{ type: 'text', text: value, styles: {} }];
const opts = (numItems = 10, cursor = null) => ({ numItems, cursor });
const search = (args, keep, pick) =>
  q('knowledge:search', (s) => ({ workspaceId: s.ws, paginationOpts: opts(), ...args(s) }), keep, pick);
const list = (args, keep, pick) =>
  q('knowledge:page', (s) => ({ workspaceId: s.ws, paginationOpts: opts(), ...args(s) }), keep, pick);
const write = (doc, id, words) =>
  step('action', 'docs:write', (s) => ({
    docId: s[doc],
    blocks: [{ id, type: 'paragraph', content: text(words) }],
    expectedRevision: 1,
  }));

/** Two pages, a message and an issue that all mention the same animal. */
function setup() {
  return [
    m('projects:create', (s) => ({ workspaceId: s.ws, name: 'Knowledge' }), 'kProject'),
    m('docs:create', (s) => ({ workspaceId: s.ws, projectId: s.kProject, title: 'Quokka handbook' }), 'kHandbook'),
    jobs(),
    write('kHandbook', 'kn-handbook', 'The quokka feeding schedule, twice a day.'),
    m('docs:create', (s) => ({ workspaceId: s.ws, projectId: s.kProject, title: 'Wombat notes' }), 'kWombat'),
    jobs(),
    write('kWombat', 'kn-wombat', 'Wombat burrows, and the odd quokka visit.'),
    m('messages:send', (s) => ({ channelId: s.channel, body: 'A **quokka** sighting at noon' })),
    m('issues:create', (s) => ({ projectId: s.kProject, title: 'Feed the quokka', description: 'Pellets, not bread' })),
  ];
}

/** One ranked list, by kind, by project, a page at a time. */
function searching() {
  return [
    search((s) => ({ projectId: s.kProject, q: 'quokka', type: 'doc' })),
    search(() => ({ workspace: true, q: 'quokka' })),
    search(() => ({ workspace: true, q: 'QUOK', type: 'message' })),
    search((s) => ({ projectId: s.kProject, q: 'quokka', type: 'issue' })),
    search(() => ({ workspace: true, q: 'pellets', type: 'issue' })),
    search(() => ({ workspace: true, q: 'wombat burrows' })),
    search(() => ({ workspace: true, q: 'quokka', type: 'row' })),
    search(() => ({ workspace: true, q: 'quokka', type: 'board' })),
    search(() => ({ workspace: true, q: ' ?! ' })),
    // The message is in the first project, not this one.
    search((s) => ({ projectId: s.kProject, q: 'sighting' })),
    search((s) => ({ projectId: s.project, q: 'sighting' })),
    // A page at a time: the cursor goes on from the first hit.
    search(() => ({ workspace: true, q: 'quokka', type: 'doc', paginationOpts: opts(1) }), 'kCursor', (v) => v.continueCursor),
    search((s) => ({ workspace: true, q: 'quokka', type: 'doc', paginationOpts: opts(1, s.kCursor) })),
    search((s) => ({ workspace: true, q: 'wombat', type: 'doc', paginationOpts: opts(1, s.kCursor) })),
  ];
}

/** What a search refuses. */
function refusals() {
  return [
    search(() => ({ q: 'quokka' })),
    search((s) => ({ projectId: s.kProject, workspace: true, q: 'quokka' })),
    search(() => ({ workspace: true, q: 'quokka', paginationOpts: opts(101) })),
    search(() => ({ workspace: true, q: 'quokka', paginationOpts: opts(0) })),
    search(() => ({ workspace: true, q: 'quokka', paginationOpts: { ...opts(), endCursor: 'more' } })),
    search(() => ({ workspace: true, q: 'quokka', paginationOpts: opts(10, 'not a cursor') })),
    search(() => ({ workspace: true, q: 'quokka', paginationOpts: opts(10, '{"version":1,"scope":"x","position":0}') })),
    search(() => ({ workspace: true, q: 'quokka', type: 'history' })),
    search(() => ({ workspace: true, q: 'x'.repeat(501) })),
    search(() => ({ workspace: true, q: Array.from({ length: 33 }, (_, i) => `w${i}`).join(' ') })),
    search(() => ({ projectId: NO_PROJECT, q: 'quokka' })),
    search((s) => ({ projectId: s.kHandbook, q: 'quokka' })),
    q('knowledge:search', () => ({ workspaceId: NO_WORKSPACE, workspace: true, q: 'quokka', paginationOpts: opts() })),
  ];
}

/** The library's list: filters, a page at a time, and what it refuses. */
function library() {
  return [
    list((s) => ({ projectId: s.kProject })),
    list(() => ({})),
    list((s) => ({ projectId: s.kProject, docType: 'note', status: 'draft', archived: false })),
    list((s) => ({ projectId: s.kProject, status: 'approved' })),
    list((s) => ({ projectId: s.kProject, tag: 'animals' })),
    list((s) => ({ projectId: s.kProject, archived: true })),
    list((s) => ({ projectId: s.kProject, folderId: null })),
    list((s) => ({ projectId: s.kProject, paginationOpts: opts(1) }), 'kPage', (v) => v.continueCursor),
    list((s) => ({ projectId: s.kProject, paginationOpts: opts(1, s.kPage) })),
    list((s) => ({ projectId: s.kProject, status: 'draft', paginationOpts: opts(1, s.kPage) })),
    list((s) => ({ projectId: s.kProject, paginationOpts: opts(0) })),
    list((s) => ({ projectId: s.kProject, docType: 'memo' })),
    list((s) => ({ projectId: s.kProject, folderIds: [s.kProject] })),
    q('knowledge:page', () => ({ workspaceId: NO_WORKSPACE, paginationOpts: opts() })),
  ];
}

/** Someone in no workspace reaches none of it. */
function others() {
  return [
    signIn('kout'),
    by('kout', search(() => ({ workspace: true, q: 'quokka' }))),
    by('kout', list(() => ({}))),
  ];
}

const NO_DOC = missing(10005);
const imported = (keep, args = () => ({})) =>
  step(
    'action',
    'knowledge:importDocument',
    (s) => ({
      workspaceId: s.ws,
      projectId: s.kwProject,
      title: 'Kiwi guide',
      markdown: 'The kiwi feeding guide',
      sourceId: 'kiwi',
      sourceHash: 'v1',
      ...args(s),
    }),
    keep,
  );
const exported = (page) => step('action', 'knowledge:exportPage', (s) => ({ docId: page(s) }));
const details = (page, keep, pick) => q('knowledge:details', (s) => ({ docId: page(s) }), keep, pick);
const metadata = (args) => m('knowledge:updateMetadata', (s) => ({ docId: s.kwGuide.docId, ...args(s) }));
const revisions = (args, keep, pick) =>
  q('knowledge:revisions', (s) => ({ docId: s.kwGuide.docId, paginationOpts: opts(2), ...args(s) }), keep, pick);
const moved = (args) => m('knowledge:move', (s) => args(s));
const guide = (s) => s.kwGuide.docId;
const chick = (s) => s.kwChick.docId;
const table = (s) => s.kwTable.docId;

/** Source imports: a new page, the same source again, and each refusal. */
function importing() {
  return [
    m('projects:create', (s) => ({ workspaceId: s.ws, name: 'Knowledge writes' }), 'kwProject'),
    imported('kwGuide'),
    imported(),
    // A changed source without a guard: the conflict names the page and its revision.
    imported(undefined, () => ({ sourceHash: 'v2', markdown: 'A changed guide' })),
    imported(undefined, () => ({ sourceHash: 'v2', expectedRevision: 0 })),
    imported(undefined, () => ({ sourceId: 'kiwi-missing', expectedRevision: 1 })),
    imported(undefined, () => ({ sourceId: ' ' })),
    imported(undefined, () => ({ sourceId: 'kiwi-both', blocks: [] })),
    imported(undefined, () => ({ sourceId: 'kiwi-title', title: '  ' })),
    imported(undefined, () => ({ sourceId: 'kiwi-tags', tags: [''] })),
    imported(undefined, () => ({ sourceId: 'kiwi-version', baseVersion: 1.5 })),
    imported('kwTable', () => ({
      sourceId: 'kiwi-table',
      title: 'Kiwi table',
      markdown: undefined,
      docType: 'reference',
      tags: ['birds'],
      reviewDueAt: 4102444800000,
      blocks: [
        { id: 'kw-heading', type: 'heading', props: { level: 2 }, content: text('Feeding times') },
        {
          id: 'kw-table', type: 'table',
          content: { type: 'tableContent', rows: [{ cells: [text('Morning'), text('Worms')] }] },
        },
      ],
    })),
    imported('kwChick', (s) => ({
      sourceId: 'kiwi-chick',
      title: 'Kiwi chick',
      parentId: s.kwGuide.docId,
      markdown: `See [the guide](atlas://doc/${s.kwGuide.docId}) and [the table](/w/x/docs/${s.kwTable.docId})`,
    })),
    // The guide again, now replaced with its guard.
    imported('kwGuide', (s) => ({
      sourceHash: 'v2',
      markdown: 'The kiwi feeding guide, revised',
      expectedRevision: s.kwGuide.revision,
      baseVersion: s.kwGuide.baseVersion,
    })),
  ];
}

/** What a page shows of itself: its export and its details. */
function reading() {
  return [
    exported(guide),
    exported(table),
    exported(chick),
    exported(() => NO_DOC),
    details(guide),
    details(chick),
    details(table),
    details(() => NO_DOC),
  ];
}

/** Metadata and review status, with each refusal. */
function reviewing() {
  return [
    metadata(() => ({ tags: [' kiwi ', 'kiwi'], docType: 'procedure', expectedMetadataVersion: 0 })),
    metadata(() => ({ tags: ['stale'], expectedMetadataVersion: 0 })),
    metadata(() => ({ status: 'approved' })),
    metadata(() => ({ status: 'in_review', sourceUrl: 'https://example.com/kiwi' })),
    metadata(() => ({ status: 'approved' })),
    metadata(() => ({ status: 'approved', expectedRevision: 0 })),
    details(guide, 'kwRevision', (v) => v.doc.revision),
    metadata((s) => ({ status: 'approved', expectedRevision: s.kwRevision })),
    metadata(() => ({ status: 'superseded' })),
    metadata((s) => ({ supersededBy: s.kwGuide.docId })),
    metadata(() => ({ supersededBy: NO_DOC })),
    metadata((s) => ({ status: 'superseded', supersededBy: s.kwTable.docId })),
    m('knowledge:updateMetadata', (s) => ({ docId: s.kwTable.docId, supersededBy: s.kwGuide.docId })),
    metadata(() => ({ status: 'draft', supersededBy: null, reviewDueAt: null, sourceUrl: null })),
    metadata(() => ({ reviewDueAt: -1 })),
    metadata(() => ({ sourceUrl: 'u'.repeat(4001) })),
    metadata(() => ({ expectedMetadataVersion: 1.5 })),
    details(guide),
  ];
}

/** The revision list a page at a time, one revision with its content, and the refusals. */
function history() {
  return [
    revisions(() => ({}), 'kwHistory', (v) => v.continueCursor),
    revisions((s) => ({ paginationOpts: opts(2, s.kwHistory) })),
    revisions(() => ({ paginationOpts: opts(20) })),
    revisions(() => ({ revision: 1, paginationOpts: opts(1) })),
    revisions(() => ({ revision: 0 })),
    revisions(() => ({ revision: 999 })),
    revisions(() => ({ paginationOpts: opts(101) })),
    q('knowledge:revisions', () => ({ docId: NO_DOC, paginationOpts: opts() })),
  ];
}

/** Moving pages in the tree and between folders, and what a move refuses. */
function moving() {
  return [
    m('folders:create', (s) => ({ projectId: s.kwProject, name: 'Kiwi folder' }), 'kwFolder'),
    m('folders:create', (s) => ({ projectId: s.kProject, name: 'Elsewhere' }), 'kwElsewhere'),
    moved((s) => ({ docId: chick(s), parentId: null })),
    moved((s) => ({ docId: chick(s), parentId: table(s) })),
    moved((s) => ({ docId: table(s), parentId: chick(s) })),
    moved((s) => ({ docId: table(s), parentId: table(s) })),
    moved((s) => ({ docId: chick(s), parentId: guide(s), folderId: s.kwFolder })),
    moved((s) => ({ docId: guide(s), parentId: null, folderId: s.kwFolder })),
    moved((s) => ({ docId: guide(s), parentId: null, folderId: s.kwElsewhere })),
    moved((s) => ({ docId: guide(s), parentId: NO_DOC })),
    moved(() => ({ docId: NO_DOC, parentId: null })),
    moved((s) => ({ docId: guide(s) })),
    details(guide),
    details(table),
    details(chick),
  ];
}

/** Someone in no workspace reaches none of it. */
function outsiders() {
  return [
    by('kout', details(guide)),
    by('kout', step('action', 'knowledge:exportPage', (s) => ({ docId: guide(s) }))),
    by('kout', metadata(() => ({ tags: ['outside'] }))),
    by('kout', moved((s) => ({ docId: guide(s), parentId: null }))),
    by('kout', revisions(() => ({}))),
    by('kout', imported(undefined, () => ({ sourceId: 'kiwi-outside' }))),
  ];
}

export default [
  ...setup(),
  ...searching(),
  ...refusals(),
  ...library(),
  ...others(),
  ...importing(),
  ...reading(),
  ...reviewing(),
  ...history(),
  ...moving(),
  ...outsiders(),
];
