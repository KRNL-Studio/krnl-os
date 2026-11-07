/* knowledge: search across pages, chat and issues, and the library's list, with their cursors and
   refusals, and someone in no workspace reaching neither.
   The pages are in a project of their own, so nothing another script files is listed with them, and
   every search uses words only this script writes. Each page's blocks have ids the script gives.
   Boards are left out: the core has no boards table yet (T7). The agent API's knowledge reads
   (knowledge_search, knowledge_fetch, docs_page, docs, doc_read) are not wired into the core's agent
   API yet, so they are not called here. */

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

export default [...setup(), ...searching(), ...refusals(), ...library(), ...others()];
