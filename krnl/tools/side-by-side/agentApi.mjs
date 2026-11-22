/* agentApi: what an agent gets back, from POST /api/agent and from the MCP server, with a device key
   the run's person made. The folder steps cover a nested path, the project filter and a folder only
   the person is let into. The knowledge steps read a page in a project of their own.

   The knowledge writes doc_metadata and doc_move change pages of that project only. The writes about
   work (issue_update, issue_comment, post and done) change issues of a project of their own too, and
   post in its channels. issue_update with ids changes several of them at once (issueBulk.ts),
   issue_undo puts back what it changed, and issue_move moves one to another project of its own.
   summon asks for runs of an agent whose key is revoked, so each is refused and none is queued.

   A search, fetch or library hit carries a link, which today's backend in the verify instance makes
   absolute (ATLAS_PUBLIC_URL is set) and the core leaves relative until it has a public address
   (KOB-325), so knowledge_search, knowledge_fetch and docs_page are called here only where they find
   nothing or refuse. History is the key owner's, who has imported none here, so history_search and
   history_session find nothing too.

   The verify instance serves http://127.0.0.1, so today's /api/mcp answers 503 "Remote MCP is not
   configured" (hub/server/mcpConfig.ts wants HTTPS) until the instance allows local MCP (KOB-348). The
   core reads its MCP origin from the same configuration (KOB-187 M1), so it refuses alike. */

import { agent, idOf, jobs, m, mayFail, mcp, q, step } from './lib.mjs';

const BOT = 'Side Bot';
/** One agent API call by `name` (or `name(state)`), with the kept key. */
const call = (action, args = () => ({}), name = BOT) =>
  agent(action, (s) => ({ key: s.agentKey, agent: typeof name === 'function' ? name(s) : name, args: args(s) }));
/** One MCP request by BOT, with the kept key. */
const rpc = (method, params = () => ({})) => mcp(method, (s) => ({ key: s.agentKey, agent: BOT, params: params(s) }));
const tool = (name, args = {}) => rpc('tools/call', () => ({ name, arguments: args }));

export default [
  mayFail(m('keys:create', (s) => ({ workspaceId: s.ws, label: 'Side by side' }), 'agentKey', (v) => v.key)),

  // The first call makes the agent a member; the rest read as it.
  call('checkin', () => ({ doing: 'Checking the side by side' })),
  call('checkin', () => ({ full: true })),
  call('heartbeat'),
  call('projects'),
  call('projects', () => ({ include_archived: true })),
  call('members'),
  // Folders the agent may see: an open one with a child, one in the other project, and one only the person is let into.
  m('folders:create', (s) => ({ projectId: s.project, name: 'Agent notes' }), 'agentFolder'),
  m('folders:create', (s) => ({ projectId: s.project, parentId: s.agentFolder, name: 'drafts' }), 'agentChild'),
  m('folders:create', (s) => ({ projectId: s.project2, name: 'Party plans' }), 'agentParty'),
  m('folders:create', (s) => ({ projectId: s.project, name: 'Agent private' }), 'agentPrivate'),
  // Kept, so the run stops if either side refuses it rather than comparing an open folder.
  m('folders:setAccess', (s) => ({ folderId: s.agentPrivate, members: [s.me] }), 'agentPrivateShut'),
  call('folders'),
  call('folders', () => ({ project: 'Launch' })),
  call('issues'),
  call('issues', () => ({ project: 'Launch' })),
  call('issues', () => ({ status: 'todo' })),
  call('issue', (s) => ({ id: s.i1 })),
  // An issue in the other workspace is not this key's to read.
  call('issue', (s) => ({ id: s.far })),
  m('messages:send', (s) => ({ channelId: s.general, body: 'Hello from the side by side' }), 'hello'),
  call('messages'),
  call('messages', () => ({ limit: 1 })),
  call('thread', (s) => ({ id: s.hello })),

  // Knowledge: a page to list and read, in a project of its own.
  m('projects:create', (s) => ({ workspaceId: s.ws, name: 'Agent knowledge' }), 'agentKnowledge'),
  m('projects:create', (s) => ({ workspaceId: s.ws, name: 'Agent empty' }), 'agentEmpty'),
  m('docs:create', (s) => ({ workspaceId: s.ws, projectId: s.agentKnowledge, title: 'Narwhal rota' }), 'agentDoc'),
  jobs(),
  step('action', 'docs:write', (s) => ({
    docId: s.agentDoc,
    blocks: [{ id: 'agent-rota', type: 'paragraph', content: [{ type: 'text', text: 'Narwhals on Tuesdays.', styles: {} }] }],
    expectedRevision: 1,
  })),
  call('docs', () => ({ project: 'Agent knowledge' })),
  call('docs', () => ({ project: 'Agent empty' })),
  call('doc_read', (s) => ({ id: s.agentDoc })),
  call('doc_read', (s) => ({ id: s.agentDoc, format: 'blocks' })),
  call('doc_read', () => ({ id: 'Narwhal rota', project: 'Agent knowledge' })),
  call('doc_read', (s) => ({ id: s.agentDoc, format: 'html' })),
  call('doc_read', () => ({})),
  call('doc_read', (s) => ({ id: s.agentDoc, workspaceId: s.ws2 })),
  call('knowledge_search', () => ({ query: 'unicornfish', project: 'Agent knowledge' })),
  call('knowledge_search', () => ({ query: 'narwhal', type: 'private-history' })),
  call('knowledge_search', () => ({})),
  call('knowledge_fetch', () => ({ id: 'not a reference' })),
  call('docs_page', () => ({ project: 'Agent empty' })),
  call('docs_page', () => ({ limit: '100' })),
  call('docs_page', () => ({ status: 'published' })),
  // A page's details and history, then its metadata and place, each with what it refuses.
  call('doc_details', (s) => ({ id: s.agentDoc })),
  call('doc_details', () => ({ id: 'Narwhal rota', project: 'Agent knowledge' })),
  call('doc_details', () => ({ id: 'No such page', project: 'Agent knowledge' })),
  call('doc_revisions', (s) => ({ id: s.agentDoc })),
  call('doc_revisions', (s) => ({ id: s.agentDoc, revision: 1 })),
  call('doc_revisions', (s) => ({ id: s.agentDoc, revision: '1' })),
  call('doc_revisions', (s) => ({ id: s.agentDoc, limit: 0 })),
  call('doc_metadata', (s) => ({ id: s.agentDoc, tags: ['good', 42] })),
  call('doc_metadata', (s) => ({ id: s.agentDoc, status: 'published' })),
  call('doc_metadata', (s) => ({ id: s.agentDoc, expectedRevision: -1 })),
  call('doc_metadata', (s) => ({ id: s.agentDoc, tags: ['versionless'] })),
  call('doc_metadata', (s) => ({ id: s.agentDoc, tags: ['rota'], expectedMetadataVersion: 0, docType: 'procedure', status: 'in_review' })),
  call('doc_metadata', (s) => ({ id: s.agentDoc, status: 'approved' })),
  call('doc_details', (s) => ({ id: s.agentDoc })),
  m('docs:create', (s) => ({ workspaceId: s.ws, projectId: s.agentKnowledge, title: 'Narwhal handover' }), 'agentDoc2'),
  jobs(),
  call('doc_move', (s) => ({ id: s.agentDoc2 })),
  call('doc_move', (s) => ({ id: s.agentDoc2, parentId: 'Narwhal rota' })),
  call('doc_move', (s) => ({ id: s.agentDoc, parentId: 'Narwhal handover' })),
  // A folder of another project is not this page's; one of its own is.
  call('doc_move', (s) => ({ id: s.agentDoc2, parentId: null, folder: 'Agent notes' })),
  call('doc_details', (s) => ({ id: s.agentDoc })),
  m('folders:create', (s) => ({ projectId: s.agentKnowledge, name: 'Narwhal folder' }), 'agentKnowFolder'),
  call('doc_move', (s) => ({ id: s.agentDoc2, parentId: null, folder: 'Narwhal folder' })),
  call('doc_details', (s) => ({ id: s.agentDoc2 })),
  call('docs', () => ({ project: 'Agent knowledge', folder: 'Narwhal folder' })),
  call('doc_move', (s) => ({ id: s.agentDoc2, parentId: null })),
  call('doc_metadata', (s) => ({ id: s.agentDoc2, supersededBy: 'Narwhal rota', project: 'Agent knowledge' })),
  call('doc_details', (s) => ({ id: s.agentDoc2 })),
  call('history_search', () => ({ query: 'narwhal' })),
  call('history_search', () => ({})),
  call('history_session', () => ({ id: 'bogus' })),

  // Work: claim an issue, report on it, change it, comment, and mark inbox items done.
  m('projects:create', (s) => ({ workspaceId: s.ws, name: 'Agent work' }), 'agentWork'),
  m('issues:create', (s) => ({ projectId: s.agentWork, title: 'Tidy the agent notes' }), 'agentIssue', idOf),
  m('issues:create', (s) => ({ projectId: s.agentWork, title: 'Sort the narwhal rota' }), 'agentIssue2', idOf),
  call('issue_update', (s) => ({ id: s.agentIssue, claim: true, comment: `On it, @${s.name}` })),
  call('issue', (s) => ({ id: s.agentIssue })),
  call('post', (s) => ({ text: 'Started on the notes', issue: s.agentIssue })),
  call('post', (s) => ({ text: 'Morning', project: 'Agent work', channel: '#general', to: s.name })),
  call('post', () => ({ text: 'Anyone?', project: 'Agent work', kind: 'question' })),
  call('post', () => ({ text: 'Hello', project: 'Agent work', channel: 'random' })),
  call('post', () => ({ text: 'Hello', project: 'Agnet work' })),
  call('post', (s) => ({ text: 'Replying', reply_to: s.hello })),
  call('post', () => ({ text: 'Hello', reply_to: 'not a message' })),
  call('post', () => ({})),
  call('post', (s) => ({ text: 'The notes are tidy.', issue: s.agentIssue, kind: 'result' })),
  call('issue', (s) => ({ id: s.agentIssue })),
  call('issue_update', (s) => ({ id: s.agentIssue, description: 'Without a revision' })),
  call('issue_update', (s) => ({ id: s.agentIssue, description: 'Late', description_revision: 7 })),
  call('issue_update', (s) => ({ id: s.agentIssue, status: 'blocked' })),
  call('issue_update', (s) => ({ id: s.agentIssue, priority: 9 })),
  call('issue_update', (s) => ({ id: s.agentIssue, assignee: 'Nobody here' })),
  call('issue_update', (s) => ({
    id: s.agentIssue, description: 'Tidy every note', description_revision: 0, status: 'review', labels: ['agent'], priority: 3, due: '2026-12-01',
  })),
  call('issue_update', (s) => ({ id: s.agentIssue2, after: s.agentIssue })),
  call('issue_update', (s) => ({ id: s.agentIssue2, after: s.agentIssue, before: s.agentIssue })),
  call('issue_update', (s) => ({ id: s.agentIssue2, status: 'in_review', after: s.agentIssue })),
  call('issue_update', (s) => ({ id: s.agentIssue, assignee: null, due: null })),
  call('issue_update', (s) => ({ id: s.agentIssue, status: 'done' })),
  call('issue_update', (s) => ({ id: s.agentIssue, claim: true })),
  call('issue_comment', (s) => ({ id: s.agentIssue, text: `@${s.name} please have a look` })),
  call('issue_comment', (s) => ({ id: s.agentIssue, text: '   ' })),
  call('issue_comment', () => ({ text: 'Which one?' })),
  // Several at once: each once, one it cannot find skipped, the comment on each; then Undo, and the refusals.
  agent(
    'issue_update',
    (s) => ({
      key: s.agentKey,
      agent: BOT,
      args: { ids: [s.agentIssue, s.agentIssue2, s.agentIssue, 'NOPE-1'], priority: 1, add_labels: ['bulk'], comment: 'Both at once' },
    }),
    'agentUndo',
    (v) => v.result.undo,
  ),
  call('issue', (s) => ({ id: s.agentIssue2 })),
  call('issue_update', (s) => ({ ids: [s.agentIssue2], title: 'One at a time' })),
  call('issue_update', (s) => ({ ids: [s.agentIssue2] })),
  call('issue_update', () => ({ ids: 'NOPE-1', status: 'done' })),
  call('issue_update', (s) => ({ ids: [s.agentIssue2], add_labels: 'bulk' })),
  call('issue_update', (s) => ({ ids: [s.agentIssue2], priority: 1 })),
  call('issue_undo', (s) => ({ undo: s.agentUndo })),
  call('issue_undo', () => ({ undo: [] })),
  call('issue_undo', (s) => ({ undo: [{ issueId: s.agentIssue2, before: {}, after: {}, seen: 0 }] })),
  call('issues', () => ({ project: 'Agent work' })),
  // Moving one to another project: its old key still finds it, and one it cannot find, or already there, stays.
  m('projects:create', (s) => ({ workspaceId: s.ws, name: 'Agent moved' }), 'agentMoved'),
  agent('issue', (s) => ({ key: s.agentKey, agent: BOT, args: { id: s.agentIssue2 } }), 'agentIssue2Key', (v) => v.result.key),
  call('issue_move', (s) => ({ ids: [s.agentIssue2, 'NOPE-1'], project: 'Agent moved' })),
  call('issue', (s) => ({ id: s.agentIssue2Key })),
  call('issue_move', (s) => ({ ids: [s.agentIssue2Key], project: 'Agent moved' })),
  call('issue_move', (s) => ({ ids: [s.agentIssue2], project: 'Nowhere' })),
  call('issue_move', () => ({ ids: 'NOPE-1', project: 'Agent moved' })),
  call('issue_move', (s) => ({ ids: [s.agentIssue2] })),
  call('issues', () => ({ project: 'Agent moved' })),
  // An inbox item of the agent's own: the person mentions it.
  // members:mentionable, not members:list: the core's list has no agent status yet (members.rs).
  q('members:mentionable', (s) => ({ workspaceId: s.ws }), 'botMember', (v) => v.find((x) => x.name === BOT).id),
  m('messages:send', (s) => ({ channelId: s.general, body: `<@${s.botMember}> the rota, please` })),
  agent('checkin', (s) => ({ key: s.agentKey, agent: BOT, args: {} }), 'botItem', (v) => v.result.waiting.find((x) => x.kind === 'mention').id),
  call('done', (s) => ({ id: s.botItem })),
  call('checkin'),
  call('done', (s) => ({ id: s.botItem, done: false })),
  call('done', (s) => ({ ids: [s.botItem] })),
  call('done', (s) => ({ ids: [s.botItem], done: false })),
  call('done', () => ({ id: 'not an item' })),
  call('done', (s) => ({ id: s.botItem, ids: [s.botItem] })),
  call('done', () => ({ ids: [5] })),
  call('done', (s) => ({ id: s.botItem, done: null })),

  // summon: a hand-off to an agent on a device key of its own (this key's first name is its own, so it
  // makes no other). That key is then revoked, so no run is queued: a queued run would show in the run
  // lists and run limits of the scripts after this one, which share the workspace. Each summon is
  // refused, the revoked device's as a result the dispatcher answers with its status.
  mayFail(m('keys:create', (s) => ({ workspaceId: s.ws, label: 'Side scout' }), 'scoutKey')),
  agent('checkin', (s) => ({ key: s.scoutKey.key, agent: 'cursor@side', args: {} }), 'scoutIn', (v) => v.result.you),
  m('keys:revoke', (s) => ({ keyId: s.scoutKey.id })),
  call('summon', () => ({ to: 'cursor@side', prompt: 'Tidy the notes' })),
  call('summon', (s) => ({ to: 'cursor@side', prompt: 'Look at this one', issue: s.agentIssue })),
  call('summon', () => ({ to: 'cursor@side', prompt: 'Tidy the notes', project: 'Agent work', cwd: '/tmp' })),
  call('summon', (s) => ({ to: s.name, prompt: 'Tidy the notes' })),
  call('summon', () => ({ to: BOT, prompt: 'Tidy the notes' })),
  call('summon', () => ({ to: 'Nobody here', prompt: 'Tidy the notes' })),
  call('summon', () => ({ to: 'cursor@side' })),
  call('summon', () => ({ to: 'cursor@side', prompt: '   ' })),
  call('summon', () => ({ prompt: 'Tidy the notes' })),
  call('summon', () => ({ to: 'cursor@side', prompt: 'Tidy the notes', project: 'No such project' })),

  // Refusals: a misspelt argument, an action nobody knows.
  call('issues', () => ({ projcet: 'Launch' })),
  call('no_such_action'),
  // A person's name is not an agent's.
  call('checkin', () => ({}), (s) => s.name),
  // A key nobody made, and none.
  agent('checkin', () => ({ key: 'atlas_not-a-key-anyone-made-not-a-key-anyone-mad', agent: BOT, args: {} })),
  agent('checkin', () => ({ agent: BOT, args: {} })),

  // The same agent over MCP.
  rpc('tools/list'),
  tool('checkin', { doing: 'Checking over MCP' }),
  tool('issues', { project: 'Launch' }),
];
