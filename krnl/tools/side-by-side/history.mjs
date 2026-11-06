/* history: a person's own conversation history. What they imported (through the browser's own import,
   historyWeb:ingestMine, as the CLI's key path is an internal mutation), the list and its filters and
   pages, the map and its decisions, the filters' values, a session's messages a window at a time, search,
   and what someone else gets. Search with words in it stops in the core, which has no full-text search
   yet (`unported!("withSearchIndex")`), so that step differs until it has. History's tables are not in
   lib.mjs's NAMES, so their ids are named by number (<t10029#1>). */

import { by, m, missing, q, signIn } from './lib.mjs';

const NO_SESSION = missing(10029);
const AT = 1_760_000_000_000;
const msg = (role, text, at = AT) => ({ role, text, at });
const session = (over = {}) => ({
  source: 'claude.ai',
  id: 'c1',
  title: 'Fix the invoice export',
  project: 'billing',
  startedAt: AT,
  from: 0,
  messages: [msg('user', 'The invoice export drops the tax line'), msg('assistant', 'The rounding happens before the tax is added, so it vanishes.', AT + 1)],
  ...over,
});
const page = (extra = {}, numItems = 10) => (s) => ({ paginationOpts: { numItems, cursor: s.cursor ?? null }, ...extra });
const first = (extra, numItems) => (s) => ({ ...page(extra, numItems)(s), paginationOpts: { numItems: numItems ?? 10, cursor: null } });

export default [
  // Nothing yet.
  q('history:list', first()),
  q('history:map', () => ({})),
  q('history:projects', () => ({})),
  q('history:facets', () => ({})),
  q('history:watcher', () => ({})),

  m('historyWeb:ingestMine', () => ({
    sessions: [
      session(),
      session({ source: 'chatgpt', id: 'g1', title: 'Trip ideas', project: 'chatgpt', startedAt: AT + 10, messages: [msg('user', 'Plan a week in Lisbon', AT + 10)] }),
      session({ id: 'c2', title: '', project: '', startedAt: AT + 20, messages: [msg('user', 'Untitled and in no project', AT + 20), msg('assistant', 'Then General.', AT + 21), msg('user', 'Thanks', AT + 22)] }),
    ],
  })),

  // The list, latest first, by project and by label, and a page at a time.
  q('history:list', first(), 'c1', (v) => v.page.find((s) => s.sourceId === 'c1')._id),
  q('history:list', first({ project: 'billing' })),
  q('history:list', first({ project: 'nowhere' })),
  q('history:list', first({ kind: 'bug fix' })),
  q('history:list', first({ automated: true, outcome: '' })),
  q('history:list', first({}, 1), 'cursor', (v) => v.continueCursor),
  q('history:list', page({}, 1)),
  q('history:list', first({}, 1.5)),
  q('history:list', first({}, 0)),
  q('history:list', first({}, -1)),
  q('history:list', () => ({ paginationOpts: { numItems: 10, cursor: 'not a cursor' } })),
  q('history:list', () => ({ paginationOpts: { numItems: 10 } })),
  q('history:list', () => ({ paginationOpts: { numItems: 10, cursor: null }, extra: 1 })),

  // The map, its decisions (none until labelled), and what can be filtered by.
  q('history:map', () => ({})),
  q('history:mapItems', () => ({ project: 'billing' })),
  q('history:projects', () => ({})),
  q('history:facets', () => ({ project: 'billing' })),
  q('history:facets', () => ({ project: '' })),

  // A session's messages, a window at a time: from the start, from the middle, past the end, and of
  // a session that is not there or an id that is not a session's.
  q('history:messages', (s) => ({ sessionId: s.c1, from: 0 })),
  q('history:messages', (s) => ({ sessionId: s.c1, from: 1, limit: 1 })),
  q('history:messages', (s) => ({ sessionId: s.c1, from: 1.5, limit: 0 })),
  q('history:messages', (s) => ({ sessionId: s.c1, from: -3 })),
  q('history:messages', (s) => ({ sessionId: s.c1, from: 99 })),
  q('history:messages', () => ({ sessionId: NO_SESSION, from: 0 })),
  q('history:messages', (s) => ({ sessionId: s.project, from: 0 })),
  q('history:messages', (s) => ({ sessionId: s.c1 })),

  // Search: a query too short to search for, arguments the validator refuses, and words.
  q('history:search', () => ({ q: ' r ' })),
  q('history:search', () => ({ q: '' })),
  q('history:search', () => ({})),
  q('history:search', () => ({ q: 'rounding', limit: 5 })),
  q('history:search', () => ({ q: 'rounding', project: 'billing' })),

  // Someone else sees none of it, and cannot clear it.
  signIn('bea'),
  by('bea', q('history:list', first())),
  by('bea', q('history:messages', (s) => ({ sessionId: s.c1, from: 0 }))),
  by('bea', q('history:map', () => ({}))),
  by('bea', q('history:mapItems', () => ({ project: 'billing' }))),
  by('bea', q('history:projects', () => ({}))),
  by('bea', q('history:facets', () => ({}))),
  by('bea', q('history:watcher', () => ({}))),
  by('bea', q('history:search', () => ({ q: 'x' }))),
  by('bea', m('history:clear', () => ({}))),
  q('history:list', first()),
];
