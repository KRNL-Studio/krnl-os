/* keys: device keys made by hand, listed and revoked, with the refusals, for an owner and for
   someone in no workspace. rooms:enter is not in the core yet, so nobody here joins as a member.

   A key is random on each side. Each step that is given one keeps it (`made`) and answers with its
   shape instead, and a listing answers with whose hint each row's is, so the comparison checks
   that the right key is listed without needing the two sides' keys to be equal. */

import { by, m, missing, q, signIn } from './lib.mjs';

const NO_KEY = missing(10018);
const KEY = /^atlas_[A-Za-z0-9_-]{43}$/;

/** Keeps a new key's id and key in state as `name`, and answers with the key's shape. */
const made = (name) => (v, s) => {
  s.keys = { ...s.keys, [name]: v.key };
  v.key = KEY.test(v.key) ? '<key>' : `not a key: ${v.key}`;
  return v.id;
};

/** A listing's rows with each hint as the key it is the end of, and its time as a time. */
const listed = (v, s) => {
  for (const k of v) {
    const whose = Object.entries(s.keys ?? {}).filter(([, key]) => key.endsWith(k.hint));
    k.hint = whose.length === 1 ? `<hint of ${whose[0][0]}>` : `not one key's hint: ${k.hint}`;
    if (typeof k.createdAt === 'number') k.createdAt = '<time>';
  }
  return v.length;
};

const list = (ws = 'ws') => q('keys:list', (s) => ({ workspaceId: s[ws] }), 'listed', listed);

/** Device keys by hand: made, listed, revoked. */
function devices() {
  const viewer = { agents: 'view', boards: 'view', chat: 'view', docs: 'none', issues: 'comment' };
  return [
    list(),
    m('keys:create', (s) => ({ workspaceId: s.ws, label: '  MacBook  ' }), 'mac', made('mac')),
    m('keys:create', (s) => ({ workspaceId: s.ws, label: 'ROG', perms: viewer }), 'rog', made('rog')),
    m('keys:create', (s) => ({ workspaceId: s.ws, label: 'x'.repeat(70) }), 'long', made('long')),
    m('keys:create', (s) => ({ workspaceId: s.ws2, label: 'Away box' }), 'away', made('away')),
    list(),
    list('ws2'),
    m('keys:revoke', (s) => ({ keyId: s.mac })),
    list(),
    // Again: nothing more to do.
    m('keys:revoke', (s) => ({ keyId: s.mac })),
    m('keys:revoke', (s) => ({ keyId: s.away })),
    list('ws2'),
    // Refusals.
    m('keys:create', (s) => ({ workspaceId: s.ws, label: '' })),
    m('keys:create', (s) => ({ workspaceId: s.ws, label: ' \n\t ' })),
    m('keys:revoke', () => ({ keyId: NO_KEY })),
    // A well-formed id from another database.
    m('keys:create', () => ({ workspaceId: 'm57ap789pmya6wv3f3h92ha8bvk5agxf', label: 'x' })),
    q('keys:list', () => ({ workspaceId: 'm57ap789pmya6wv3f3h92ha8bvk5agxf' })),
    // Arguments their validators refuse, and the wrong kind.
    m('keys:create', (s) => ({ workspaceId: s.project, label: 'x' })),
    m('keys:create', (s) => ({ workspaceId: s.ws })),
    m('keys:create', (s) => ({ workspaceId: s.ws, label: 'x', perms: { ...viewer, runs: 'view' } })),
    m('keys:create', (s) => ({ workspaceId: s.ws, label: 'x', perms: { ...viewer, docs: 'admin' } })),
    m('keys:create', (s) => ({ workspaceId: s.ws, label: 'x', perms: null })),
    m('keys:create', (s) => ({ workspaceId: s.ws, label: 'x', extra: 1 })),
    q('keys:list', (s) => ({ workspaceId: s.channel })),
    m('keys:revoke', (s) => ({ keyId: s.ws })),
    m('keys:revoke', (s) => ({ keyId: s.rog, extra: 1 })),
    q('keys:revoke', (s) => ({ keyId: s.rog })),
    m('keys:list', (s) => ({ workspaceId: s.ws })),
  ];
}

/** Someone in no workspace makes, lists and revokes nothing there. */
function outsider() {
  return [
    signIn('out'),
    by('out', m('keys:create', (s) => ({ workspaceId: s.ws, label: 'Mine now' }))),
    by('out', q('keys:list', (s) => ({ workspaceId: s.ws }))),
    by('out', m('keys:revoke', (s) => ({ keyId: s.rog }))),
    by('out', m('keys:revoke', () => ({ keyId: NO_KEY }))),
    list(),
  ];
}

export default [...devices(), ...outsider()];
