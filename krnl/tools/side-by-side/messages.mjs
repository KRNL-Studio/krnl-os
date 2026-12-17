/* messages: posting, threads, pages, editing, resolving and deleting, with the refusals. */

import { by, idOf, m, NO_MESSAGE, q, signIn } from './lib.mjs';

/** Posting and reading: a channel's first page, a thread, and a cursor. */
function posting() {
  const retry = (s) => ({ channelId: s.channel, body: 'Another reply', parentId: s.m1, needsReply: false, sendId: 'one-delivery-12345678' });
  return [
    q('messages:channel', (s) => ({ channelId: s.channel })),
    m('messages:deliver', (s) => ({ channelId: s.channel, body: 'Kick-off: the checklist is in the plan.', needsReply: false }), 'm1', idOf),
    m('messages:deliver', (s) => ({ channelId: s.channel, body: 'Second message', needsReply: false }), 'm2', idOf),
    m('messages:send', (s) => ({ channelId: s.channel, body: 'A reply in the thread', parentId: s.m1 })),
    m('messages:deliver', retry),
    m('messages:deliver', retry),
    m('messages:deliver', (s) => ({ ...retry(s), sendId: '' })),
    q('messages:list', (s) => ({ channelId: s.channel, paginationOpts: { cursor: null, numItems: 40 } })),
    q('messages:list', (s) => ({ channelId: s.channel, paginationOpts: { cursor: null, numItems: 1 } }), 'page1', (v) => v.continueCursor),
    q('messages:list', (s) => ({ channelId: s.channel, paginationOpts: { cursor: s.page1, numItems: 1 } })),
    q('messages:thread', (s) => ({ rootId: s.m1, limit: 200 })),
    q('messages:channel', (s) => ({ channelId: s.channel })),
  ];
}

/** messages:edit, resolve, remove and removeMany, with the thread cases for deletes. */
function chat() {
  const thread = (k) => (s) => ({ rootId: s[k], limit: 200 });
  const page = (s) => ({ channelId: s.channel, paginationOpts: { cursor: null, numItems: 40 } });
  const send = (keep, body, parent) => m('messages:send', (s) => ({ channelId: s.channel, body, ...(parent ? { parentId: s[parent] } : {}) }), keep);
  return [
    // Editing.
    m('messages:deliver', (s) => ({ channelId: s.channel, body: 'first' }), 'e1', idOf),
    m('messages:edit', (s) => ({ id: s.e1, body: '  first, edited  ' })),
    q('messages:thread', thread('e1')),
    m('messages:edit', (s) => ({ id: s.e1, body: ' \n ' })),
    m('messages:edit', (s) => ({ id: s.e1, body: 'a'.repeat(20001) })),
    m('messages:edit', (s) => ({ id: s.e1, body: '\u{feff}é'.repeat(10000) })),
    m('messages:edit', (s) => ({ id: s.e1, body: 'first, edited' })),
    m('messages:edit', (s) => ({ id: s.e1, body: `<@${s.me}> and <@${s.me}> again` })),
    q('messages:thread', thread('e1')),
    m('messages:edit', (s) => ({ id: s.e1, body: 'no one now' })),
    q('messages:thread', thread('e1')),
    m('messages:edit', () => ({ id: NO_MESSAGE, body: 'x' })),
    // A question nobody was asked, then someone is.
    m('messages:deliver', (s) => ({ channelId: s.channel, body: 'anyone?', needsReply: true, kind: 'question' }), 'qn', idOf),
    m('messages:edit', (s) => ({ id: s.qn, body: 'still nobody?' })),
    q('messages:thread', thread('qn')),
    m('messages:edit', (s) => ({ id: s.qn, body: `<@${s.me}> anyone?` })),
    q('messages:thread', thread('qn')),
    // Resolving.
    m('messages:resolve', (s) => ({ id: s.qn, resolved: true })),
    q('messages:thread', thread('qn')),
    m('messages:resolve', (s) => ({ id: s.qn, resolved: true })),
    m('messages:resolve', (s) => ({ id: s.qn, resolved: false })),
    q('messages:thread', thread('qn')),
    m('messages:resolve', (s) => ({ id: s.e1, resolved: false })),
    m('messages:resolve', () => ({ id: NO_MESSAGE, resolved: true })),
    // A thread: a reply goes, then the root, which stays as a deleted line while it has replies.
    send('root', 'root'),
    send('r1', 'r1', 'root'),
    send('r2', 'r2', 'root'),
    send('r3', 'r3 to a reply', 'r1'),
    m('messages:edit', (s) => ({ id: s.r1, body: 'r1, edited' })),
    m('messages:resolve', (s) => ({ id: s.r2, resolved: true })),
    m('messages:resolve', (s) => ({ id: s.root, resolved: true })),
    m('messages:remove', (s) => ({ id: s.r1 })),
    q('messages:thread', thread('root')),
    m('messages:remove', (s) => ({ id: s.root })),
    q('messages:thread', thread('root')),
    q('messages:list', page),
    m('messages:edit', (s) => ({ id: s.root, body: 'back' })),
    m('messages:resolve', (s) => ({ id: s.root, resolved: false })),
    m('messages:remove', (s) => ({ id: s.root })),
    send('r4', 'r4 after the root went', 'root'),
    q('messages:thread', thread('root')),
    m('messages:remove', (s) => ({ id: s.r2 })),
    m('messages:remove', (s) => ({ id: s.r3 })),
    q('messages:thread', thread('root')),
    // The last reply of a deleted root takes the root with it.
    m('messages:remove', (s) => ({ id: s.r4 })),
    q('messages:thread', thread('root')),
    q('messages:list', page),
    m('messages:remove', (s) => ({ id: s.root })),
    m('messages:remove', (s) => ({ id: s.r2 })),
    m('messages:resolve', (s) => ({ id: s.root, resolved: true })),
    m('messages:edit', (s) => ({ id: s.root, body: 'x' })),
    // A root with no replies goes at once.
    send('lone', 'lone'),
    m('messages:remove', (s) => ({ id: s.lone })),
    q('messages:thread', thread('lone')),
    // A root kept while its replies all go stays.
    send('kept', 'kept'),
    send('k1', 'k1', 'kept'),
    m('messages:remove', (s) => ({ id: s.k1 })),
    q('messages:thread', thread('kept')),
    m('messages:remove', (s) => ({ id: s.kept })),
    q('messages:thread', thread('kept')),
    // Deleting many.
    send('a', 'a'),
    send('b', 'b'),
    send('t', 't'),
    send('t1', 't1', 't'),
    send('u', 'u'),
    send('u1', 'u1', 'u'),
    m('messages:removeMany', (s) => ({ workspaceId: s.ws, ids: [s.a, s.b, s.a, s.t] })),
    q('messages:thread', thread('t')),
    m('messages:removeMany', (s) => ({ workspaceId: s.ws, ids: [s.t, s.t1, s.a, NO_MESSAGE] })),
    q('messages:thread', thread('t')),
    m('messages:removeMany', (s) => ({ workspaceId: s.ws, ids: [s.u, s.u1, s.u] })),
    q('messages:thread', thread('u')),
    m('messages:removeMany', (s) => ({ workspaceId: s.ws, ids: [] })),
    send('c', 'c'),
    m('messages:removeMany', (s) => ({ workspaceId: s.ws, ids: Array(101).fill(s.c) })),
    m('messages:removeMany', (s) => ({ workspaceId: s.ws, ids: Array(100).fill(s.c) })),
    m('messages:send', (s) => ({ channelId: s.general2, body: 'there' }), 'there'),
    send('d', 'd'),
    m('messages:removeMany', (s) => ({ workspaceId: s.ws, ids: [s.there, s.d] })),
    m('messages:removeMany', (s) => ({ workspaceId: s.ws2, ids: [s.there] })),
    // The general channel.
    m('messages:send', (s) => ({ channelId: s.general, body: 'gen' }), 'gen'),
    m('messages:edit', (s) => ({ id: s.gen, body: 'gen, edited' })),
    m('messages:remove', (s) => ({ id: s.gen })),
    // Bad arguments and the wrong kind.
    m('messages:edit', (s) => ({ id: s.channel, body: 'x' })),
    m('messages:remove', (s) => ({ id: s.lone, extra: 1 })),
    m('messages:resolve', (s) => ({ id: s.lone })),
    m('messages:removeMany', (s) => ({ workspaceId: s.ws, ids: [null] })),
    q('messages:remove', (s) => ({ id: s.lone })),
    q('messages:list', page),
    q('messages:channel', (s) => ({ channelId: s.channel })),
  ];
}

/** Someone in no workspace reads nothing in its channel and changes nothing there. */
function outsider() {
  return [
    signIn('out'),
    by('out', q('messages:channel', (s) => ({ channelId: s.channel }))),
    by('out', q('messages:list', (s) => ({ channelId: s.channel, paginationOpts: { cursor: null, numItems: 40 } }))),
    by('out', q('messages:thread', (s) => ({ rootId: s.m1, limit: 200 }))),
    by('out', m('messages:send', (s) => ({ channelId: s.channel, body: 'let me in' }))),
    by('out', m('messages:edit', (s) => ({ id: s.m1, body: 'mine now' }))),
    by('out', m('messages:resolve', (s) => ({ id: s.m1, resolved: true }))),
    by('out', m('messages:remove', (s) => ({ id: s.m1 }))),
    by('out', m('messages:removeMany', (s) => ({ workspaceId: s.ws, ids: [s.m1] }))),
  ];
}

export default [...posting(), ...outsider(), ...chat()];
