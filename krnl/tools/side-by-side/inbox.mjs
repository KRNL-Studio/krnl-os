/* inbox: the listings and the badge, every change a person makes to their items, and the refusals.
   An item comes from someone else's mention, reply or assignment (lib/notify.ts), in a workspace two
   people share. In the setup's workspace the lists are empty on both sides and the changes find
   nothing of the caller's to change. Then two people share a workspace of their own, and the items an
   issue's changes and comments leave each of them (issues.ts tellAssignee, the notice that an issue is
   done, and commentOn) are listed. */

import { by, m, missing, NO_PROJECT, q, signIn } from './lib.mjs';

const NO_NOTICE = missing(10011);
const NO_WORKSPACE = missing(10017);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// One time for both sides, read once, so a snooze ends at the same moment on each.
const SOON = Date.now() + HOUR;
const many = (n) => Array.from({ length: n }, () => NO_NOTICE);
const tia = (s) => by('tia', s);
const uma = (s) => by('uma', s);
/** Who's member id in Tia's workspace, from her list kept as `npeople`. */
const idIn = (who) => (s) => s.npeople.find((p) => p.member.name.toLowerCase().endsWith(who)).member._id;
const umaId = idIn('uma');

export default [
  // The listings and the badge, as the shell and the inbox page ask for them.
  q('inbox:unreadCount', (s) => ({ workspaceId: s.ws })),
  q('inbox:waitingCount', (s) => ({ workspaceId: s.ws })),
  q('inbox:list', (s) => ({ workspaceId: s.ws })),
  q('inbox:list', (s) => ({ workspaceId: s.ws, done: false })),
  q('inbox:list', (s) => ({ workspaceId: s.ws, done: true })),
  q('inbox:snoozed', (s) => ({ workspaceId: s.ws })),
  // A workspace that is not there: nothing, and no refusal.
  q('inbox:list', () => ({ workspaceId: NO_WORKSPACE })),
  q('inbox:unreadCount', () => ({ workspaceId: NO_WORKSPACE })),
  q('inbox:waitingCount', () => ({ workspaceId: NO_WORKSPACE })),
  q('inbox:snoozed', () => ({ workspaceId: NO_WORKSPACE })),
  // Arguments the validators refuse.
  q('inbox:list', () => ({ workspaceId: 'nonsense' })),
  q('inbox:list', (s) => ({ workspaceId: s.ws, done: 'yes' })),
  q('inbox:list', (s) => ({ workspaceId: s.ws, done: null })),
  q('inbox:unreadCount', (s) => ({ workspaceId: s.ws, extra: 1 })),
  q('inbox:waitingCount', (s) => ({ workspaceId: s.ws, extra: 1 })),
  q('inbox:snoozed', () => ({ workspaceId: NO_PROJECT })),
  q('inbox:snoozed', () => ({})),

  // One item: gone, or not an item.
  m('inbox:markRead', () => ({ id: NO_NOTICE })),
  m('inbox:markRead', () => ({ id: 'nonsense' })),
  m('inbox:markRead', () => ({ id: NO_PROJECT })),
  m('inbox:setDone', () => ({ id: NO_NOTICE, done: true })),
  m('inbox:setDone', () => ({ id: NO_NOTICE, done: false })),
  m('inbox:setDone', () => ({ id: NO_NOTICE })),
  m('inbox:setDone', () => ({ id: NO_NOTICE, done: 1 })),

  // Many items at once: none named, one that is gone, and one too many.
  m('inbox:markManyRead', (s) => ({ workspaceId: s.ws, ids: [] })),
  m('inbox:markManyRead', (s) => ({ workspaceId: s.ws, ids: [NO_NOTICE, NO_NOTICE] })),
  m('inbox:markManyRead', (s) => ({ workspaceId: s.ws, ids: many(201) })),
  m('inbox:markManyRead', (s) => ({ workspaceId: s.ws, ids: [NO_PROJECT] })),
  m('inbox:markManyDone', (s) => ({ workspaceId: s.ws, ids: many(201) })),
  m('inbox:markManyDone', (s) => ({ workspaceId: s.ws, ids: 'all' })),
  m('inbox:markManyDone', (s) => ({ workspaceId: s.ws, ids: [NO_NOTICE] }), 'stamp'),
  m('inbox:restoreDone', (s) => ({ workspaceId: s.ws, at: s.stamp })),
  m('inbox:restoreDone', (s) => ({ workspaceId: s.ws, at: 0 })),
  m('inbox:restoreDone', (s) => ({ workspaceId: s.ws, at: '0' })),
  m('inbox:reopenMany', (s) => ({ workspaceId: s.ws, ids: [] })),
  m('inbox:reopenMany', (s) => ({ workspaceId: s.ws, ids: [NO_NOTICE, NO_NOTICE] })),
  m('inbox:reopenMany', (s) => ({ workspaceId: s.ws, ids: many(201) })),

  // Snoozing: nothing to snooze, the limits on when, and bringing back.
  m('inbox:snooze', (s) => ({ workspaceId: s.ws, ids: [NO_NOTICE], until: SOON })),
  m('inbox:snooze', (s) => ({ workspaceId: s.ws, ids: [], until: SOON })),
  m('inbox:snooze', (s) => ({ workspaceId: s.ws, ids: [NO_NOTICE], until: 0 })),
  m('inbox:snooze', (s) => ({ workspaceId: s.ws, ids: [NO_NOTICE], until: SOON + 400 * DAY })),
  m('inbox:snooze', (s) => ({ workspaceId: s.ws, ids: many(201), until: SOON })),
  m('inbox:snooze', (s) => ({ workspaceId: s.ws, ids: [NO_NOTICE] })),
  m('inbox:unsnooze', (s) => ({ workspaceId: s.ws, ids: [NO_NOTICE] })),
  m('inbox:unsnooze', (s) => ({ workspaceId: s.ws, ids: many(201) })),

  // Someone who is not in the workspace: empty listings, and every change refused.
  signIn('bea'),
  by('bea', q('inbox:list', (s) => ({ workspaceId: s.ws }))),
  by('bea', q('inbox:unreadCount', (s) => ({ workspaceId: s.ws }))),
  by('bea', q('inbox:waitingCount', (s) => ({ workspaceId: s.ws }))),
  by('bea', q('inbox:snoozed', (s) => ({ workspaceId: s.ws }))),
  by('bea', m('inbox:markManyRead', (s) => ({ workspaceId: s.ws, ids: [] }))),
  by('bea', m('inbox:markManyDone', (s) => ({ workspaceId: s.ws, ids: [NO_NOTICE] }))),
  by('bea', m('inbox:reopenMany', (s) => ({ workspaceId: s.ws, ids: [] }))),
  by('bea', m('inbox:restoreDone', (s) => ({ workspaceId: s.ws, at: 0 }))),
  by('bea', m('inbox:snooze', (s) => ({ workspaceId: s.ws, ids: [], until: 0 }))),
  by('bea', m('inbox:unsnooze', (s) => ({ workspaceId: s.ws, ids: many(201) }))),
  by('bea', m('inbox:markRead', () => ({ id: NO_NOTICE }))),

  // Tia's workspace, which Uma joins with a code: what an issue's changes and comments tell each.
  signIn('tia'),
  tia(m('workspaces:create', () => ({ name: 'Notices' }), 'nws')),
  tia(m('projects:create', (s) => ({ workspaceId: s.nws, name: 'Vale' }), 'nvale')),
  tia(m('rooms:createCode', (s) => ({ workspaceId: s.nws }), 'ncode')),
  signIn('uma'),
  uma(m('rooms:enter', (s) => ({ code: s.ncode.display }))),
  tia(q('members:list', (s) => ({ workspaceId: s.nws }), 'npeople')),
  // Given an issue: Uma hears; Tia, giving one to herself, does not.
  tia(m('issues:create', (s) => ({ projectId: s.nvale, title: 'Ship it', assigneeId: umaId(s) }), 'ship')),
  tia(m('issues:create', (s) => ({ projectId: s.nvale, title: 'Mine', assigneeId: idIn('tia')(s) }))),
  uma(q('inbox:list', (s) => ({ workspaceId: s.nws }))),
  // Done: whoever filed it hears, unless they marked it done themselves.
  uma(m('issues:create', (s) => ({ projectId: s.nvale, title: 'Logo' }), 'logo')),
  tia(m('issues:update', (s) => ({ issueId: s.logo.id, status: 'done' }))),
  // Comments: whom one mentions hears it as a mention, and its assignee and creator as a comment, once each.
  tia(m('issues:comment', (s) => ({ issueId: s.ship.id, body: `Looks good, <@${umaId(s)}>` }))),
  tia(m('issues:comment', (s) => ({ issueId: s.logo.id, body: 'Thanks for the logo' }))),
  uma(q('inbox:list', (s) => ({ workspaceId: s.nws }))),
  uma(q('inbox:unreadCount', (s) => ({ workspaceId: s.nws }))),
  uma(m('issues:update', (s) => ({ issueId: s.ship.id, status: 'done' }))),
  uma(m('issues:comment', (s) => ({ issueId: s.ship.id, body: 'Shipped' }))),
  tia(q('inbox:list', (s) => ({ workspaceId: s.nws }))),
  tia(q('inbox:unreadCount', (s) => ({ workspaceId: s.nws }))),
  // A question Tia asks Uma waits on Uma, read or not, and on nobody else: the orange Inbox count.
  tia(m('channels:create', (s) => ({ workspaceId: s.nws, name: 'budget' }), 'nchan')),
  tia(m('messages:deliver', (s) => ({ channelId: s.nchan, body: `<@${umaId(s)}> can you sign off the budget?`, needsReply: true }))),
  uma(q('inbox:waitingCount', (s) => ({ workspaceId: s.nws }))),
  uma(q('inbox:unreadCount', (s) => ({ workspaceId: s.nws }))),
  uma(q('inbox:list', (s) => ({ workspaceId: s.nws }), 'ulist')),
  uma(m('inbox:markManyRead', (s) => ({ workspaceId: s.nws, ids: s.ulist.map((i) => i.n._id) }))),
  uma(q('inbox:unreadCount', (s) => ({ workspaceId: s.nws }))),
  uma(q('inbox:waitingCount', (s) => ({ workspaceId: s.nws }))),
  tia(q('inbox:waitingCount', (s) => ({ workspaceId: s.nws }))),
];
