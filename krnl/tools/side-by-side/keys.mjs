/* keys: connecting a device, device keys made by hand, workspace API keys, listing and revoking
   them, with the refusals, for an owner and for someone in no workspace. rooms:enter is not in the
   core yet, so nobody here joins as a member. redeemPairing has no RPC: a code is never redeemed
   here, so a pairing stays waiting.

   Keys and pairing codes are random on each side. Each step that is given one keeps it (`made`) and
   answers with its shape instead, and a listing answers with whose hint each row's is, so the
   comparison checks that the right key is listed without needing the two sides' keys to be equal. */

import { by, m, missing, q, signIn } from './lib.mjs';

const NO_KEY = missing(10018);
const NO_PAIRING = missing(10021);
const KEY = /^atlas_[A-Za-z0-9_-]{43}$/;
const CODE = /^[A-HJKMNP-Z2-9]{14}$/;

/** Keeps a new key in state under `name`, answers with its shape, and keeps its id. */
const made = (name) => (v, s) => {
  s.keys = { ...s.keys, [name]: v.key };
  v.key = KEY.test(v.key) ? '<key>' : `not a key: ${v.key}`;
  return v.id;
};

/** A pairing's code as its shape; keeps the pairing's id. */
const paired = (v) => {
  v.code = CODE.test(v.code) ? '<code>' : `not a code: ${v.code}`;
  return v.pairingId;
};

/** A listing's rows with each hint as the key it is the end of, and its time as a time. A hint is
 *  the key's last four characters (keys.ts `key.slice(-4)`), so a longer one, the key itself
 *  included, is never taken for a hint. */
const listed = (v, s) => {
  for (const k of v) {
    const hint = typeof k.hint === 'string' && k.hint.length === 4 ? k.hint : null;
    const whose = hint ? Object.entries(s.keys ?? {}).filter(([, key]) => key.endsWith(hint)) : [];
    k.hint = whose.length === 1 ? `<hint of ${whose[0][0]}>` : `not one key's hint (${typeof k.hint}, ${String(k.hint).length} characters)`;
    if (typeof k.createdAt === 'number') k.createdAt = '<time>';
  }
  return v.length;
};

const list = (ws = 'ws') => q('keys:list', (s) => ({ workspaceId: s[ws] }), 'listed', listed);
const workspaceKeys = (ws = 'ws') => q('keys:workspaceKeys', (s) => ({ workspaceId: s[ws] }), 'listed', listed);
const ELSEWHERE = 'm57ap789pmya6wv3f3h92ha8bvk5agxf';

/** Connecting a device: a code for the setup command, and the page that watches it. */
function pairing() {
  const viewer = { agents: 'view', boards: 'view', chat: 'view', docs: 'none', issues: 'comment' };
  return [
    m('keys:startPairing', (s) => ({ workspaceId: s.ws, label: '  MacBook  ' }), 'p1', paired),
    q('keys:pairing', (s) => ({ pairingId: s.p1 })),
    m('keys:startPairing', (s) => ({ workspaceId: s.ws, label: 'Hosted bot', perms: viewer, invited: true }), 'p2', paired),
    q('keys:pairing', (s) => ({ pairingId: s.p2 })),
    m('keys:startPairing', (s) => ({ workspaceId: s.ws2, label: 'x'.repeat(70), invited: false }), 'p3', paired),
    q('keys:pairing', (s) => ({ pairingId: s.p3 })),
    q('keys:pairing', () => ({ pairingId: NO_PAIRING })),
    m('keys:startPairing', (s) => ({ workspaceId: s.ws, label: ' \n ' })),
    m('keys:startPairing', () => ({ workspaceId: ELSEWHERE, label: 'x' })),
    m('keys:startPairing', (s) => ({ workspaceId: s.ws, label: 'x', invited: null })),
    m('keys:startPairing', (s) => ({ workspaceId: s.ws, label: 'x', perms: { ...viewer, docs: 'all' } })),
    m('keys:startPairing', (s) => ({ workspaceId: s.project, label: 'x' })),
    q('keys:pairing', (s) => ({ pairingId: s.ws })),
    q('keys:pairing', (s) => ({ pairingId: s.p1, extra: 1 })),
  ];
}

/** Device keys by hand: made, listed, revoked one at a time and several at once. */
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
    // Several at once: each once, and each that cannot go says why.
    m('keys:create', (s) => ({ workspaceId: s.ws, label: 'One' }), 'one', made('one')),
    m('keys:create', (s) => ({ workspaceId: s.ws, label: 'Two' }), 'two', made('two')),
    m('keys:create', (s) => ({ workspaceId: s.ws2, label: 'There' }), 'there', made('there')),
    m('keys:revokeMany', (s) => ({ workspaceId: s.ws, keyIds: [s.one, s.two, s.one, s.mac, NO_KEY, s.there] })),
    m('keys:revokeMany', (s) => ({ workspaceId: s.ws, keyIds: [] })),
    m('keys:revokeMany', (s) => ({ workspaceId: s.ws, keyIds: Array(101).fill(s.rog) })),
    m('keys:revokeMany', (s) => ({ workspaceId: s.ws, keyIds: Array(100).fill(s.one) })),
    list(),
    list('ws2'),
    // Refusals.
    m('keys:create', (s) => ({ workspaceId: s.ws, label: '' })),
    m('keys:create', (s) => ({ workspaceId: s.ws, label: ' \n\t ' })),
    m('keys:revoke', () => ({ keyId: NO_KEY })),
    m('keys:create', () => ({ workspaceId: ELSEWHERE, label: 'x' })),
    q('keys:list', () => ({ workspaceId: ELSEWHERE })),
    m('keys:revokeMany', () => ({ workspaceId: ELSEWHERE, keyIds: [] })),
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
    m('keys:revokeMany', (s) => ({ workspaceId: s.ws, keyIds: [s.ws] })),
    m('keys:revokeMany', (s) => ({ workspaceId: s.ws })),
    q('keys:revoke', (s) => ({ keyId: s.rog })),
    m('keys:list', (s) => ({ workspaceId: s.ws })),
  ];
}

/** Workspace API keys (KOB-144): an owner's, for chosen projects, for a year at most. */
function workspace() {
  const make = (over) => (s) => ({ workspaceId: s.ws, name: 'release-bot', projectIds: [s.project], level: 'write', days: 30, ...over(s) });
  return [
    workspaceKeys(),
    m('keys:createWorkspaceKey', make(() => ({ days: 366 }))),
    m('keys:createWorkspaceKey', make(() => ({ days: 0 }))),
    m('keys:createWorkspaceKey', make(() => ({ days: 1.5 }))),
    m('keys:createWorkspaceKey', make(() => ({ projectIds: [] }))),
    m('keys:createWorkspaceKey', make((s) => ({ name: s.name }))),
    m('keys:createWorkspaceKey', make(() => ({ name: 'bot@mac' }))),
    m('keys:createWorkspaceKey', make(() => ({ name: ' <bot> ' }))),
    m('keys:createWorkspaceKey', make(() => ({ name: '   ' }))),
    m('keys:createWorkspaceKey', make((s) => ({ projectIds: [s.away] }))),
    m('keys:createWorkspaceKey', make((s) => ({ projectIds: [s.project, s.away] }))),
    m('keys:createWorkspaceKey', make(() => ({})), 'bot', made('bot')),
    m('keys:createWorkspaceKey', make(() => ({}))),
    m('keys:createWorkspaceKey', make((s) => ({ name: 'reader', level: 'read', days: 365, projectIds: [s.project2, s.project, s.project2] })), 'reader', made('reader')),
    workspaceKeys(),
    // Not device keys.
    list(),
    m('keys:revoke', (s) => ({ keyId: s.bot })),
    workspaceKeys(),
    m('keys:revokeMany', (s) => ({ workspaceId: s.ws, keyIds: [s.reader, s.bot] })),
    workspaceKeys(),
    workspaceKeys('ws2'),
    m('keys:createWorkspaceKey', make(() => ({ workspaceId: ELSEWHERE }))),
    q('keys:workspaceKeys', () => ({ workspaceId: ELSEWHERE })),
    // Arguments their validators refuse.
    m('keys:createWorkspaceKey', make(() => ({ level: 'admin' }))),
    m('keys:createWorkspaceKey', make((s) => ({ projectIds: [s.ws] }))),
    m('keys:createWorkspaceKey', make(() => ({ days: '30' }))),
    m('keys:createWorkspaceKey', make(() => ({ extra: 1 }))),
    q('keys:workspaceKeys', (s) => ({ workspaceId: s.project })),
  ];
}

/** Someone in no workspace connects, makes, lists and revokes nothing there. */
function outsider() {
  return [
    signIn('out'),
    by('out', m('keys:startPairing', (s) => ({ workspaceId: s.ws, label: 'Mine now' }))),
    by('out', q('keys:pairing', (s) => ({ pairingId: s.p1 }))),
    by('out', q('keys:pairing', () => ({ pairingId: NO_PAIRING }))),
    by('out', m('keys:create', (s) => ({ workspaceId: s.ws, label: 'Mine now' }))),
    by('out', q('keys:list', (s) => ({ workspaceId: s.ws }))),
    by('out', m('keys:revoke', (s) => ({ keyId: s.rog }))),
    by('out', m('keys:revoke', () => ({ keyId: NO_KEY }))),
    by('out', m('keys:revokeMany', (s) => ({ workspaceId: s.ws, keyIds: [s.rog] }))),
    by('out', m('keys:createWorkspaceKey', (s) => ({ workspaceId: s.ws, name: 'mine', projectIds: [s.project], level: 'read', days: 1 }))),
    by('out', q('keys:workspaceKeys', (s) => ({ workspaceId: s.ws }))),
    list(),
    workspaceKeys(),
  ];
}

export default [...pairing(), ...devices(), ...workspace(), ...outsider()];
