/* mcpOAuth.ts:129-144 existingAgent, through its public query. Missing names, ordinary device
   keys/named agents, owner/admin/member access, removed membership and exact validators compare
   here. Consent/exchange and invited-key provisioning are unported: positive { perms } and revoked
   invited-key results are seeded ONLY in Rust, not proved through consent by this script.
   UTF-16 fixtures keep surrogate pairs intact; malformed slice edges use the unchanged shared helper.
   Private fixture workspace, no runs, registrations, tokens, new normalisers or hidden answers.
   The distinct two-letter aliases fit the runner's default 11-letter prefix within 20 letters. */
import { agent, by, m, missing, q, signIn } from './lib.mjs';

const owner = (step) => by('eo', step);
const DEVICE = 'oauth-lookup@rog';
const NAMED = 'Lookup Scout';
const LONG = `${'a'.repeat(58)}😀`;
const lookup = (name, workspace = (s) => s.oeWorkspace) =>
  q('mcpOAuth:existingAgent', (s) => ({ workspaceId: workspace(s), name }));

export default [
  signIn('eo'),
  owner(m('workspaces:create', () => ({ name: 'OAuth existing agent' }), 'oeWorkspace')),
  owner(q('workspaces:get', (s) => ({ workspaceId: s.oeWorkspace }), 'oeOwner', (v, s) => {
    s.oeOwnerName = v.me.name;
    return v.me._id;
  })),
  owner(lookup(NAMED)),
  owner(q('mcpOAuth:existingAgent', (s) => ({ workspaceId: s.oeWorkspace, name: s.oeOwnerName }))),
  ...['', ' \n ', '<missing>\n', 'missing', `${LONG}suffix`].map((name) => owner(lookup(name))),
  owner(lookup(NAMED, () => missing(10017))),
  owner(lookup(NAMED, (s) => s.project)),
  owner(q('mcpOAuth:existingAgent', (s) => ({ workspaceId: s.oeWorkspace }))),
  ...[null, 1, {}].map((name) => owner(lookup(name))),
  owner(q('mcpOAuth:existingAgent', (s) => ({ workspaceId: s.oeWorkspace, name: NAMED, extra: true }))),

  owner(m('rooms:createCode', (s) => ({ workspaceId: s.oeWorkspace, role: 'admin' }), 'oeAdminCode')),
  owner(m('rooms:createCode', (s) => ({ workspaceId: s.oeWorkspace }), 'oeMemberCode')),
  signIn('ea'),
  by('ea', m('rooms:enter', (s) => ({ code: s.oeAdminCode.display }))),
  signIn('em'),
  by('em', m('rooms:enter', (s) => ({ code: s.oeMemberCode.display }))),
  by('em', q('workspaces:get', (s) => ({ workspaceId: s.oeWorkspace }), 'oeMember', (v) => v.me._id)),
  signIn('ez'),
  by('ez', lookup(NAMED)),
  by('ez', q('mcpOAuth:existingAgent', (s) => ({ workspaceId: s.oeWorkspace, name: null }))),

  // These paths are implemented. A real device and named agents still lack an invited key.
  owner(m('keys:create', (s) => ({ workspaceId: s.oeWorkspace, label: 'OAuth lookup device' }), 'oeKey')),
  agent('checkin', (s) => ({ key: s.oeKey.key, agent: DEVICE, args: {} })),
  owner(q('members:mentionable', (s) => ({ workspaceId: s.oeWorkspace }), 'oeHost', (v) => v.find((row) => row.name === DEVICE)?.id)),
  owner(m('agents:createAgent', (s) => ({ workspaceId: s.oeWorkspace, name: NAMED, hostId: s.oeHost }), 'oeNamed')),
  owner(m('agents:createAgent', (s) => ({ workspaceId: s.oeWorkspace, name: LONG, hostId: s.oeHost }), 'oeLong')),
  ...[DEVICE, NAMED, `\ufeff\u00a0 ${NAMED}\r\n`, `${LONG}suffix`, '\u0085Lookup Scout'].map((name) => owner(lookup(name))),
  by('ea', lookup(NAMED)),
  by('em', lookup(NAMED)),
  by('em', lookup('missing')),
  // Kept, so each must succeed on both sides before the lookups after it are compared.
  owner(m('keys:revoke', (s) => ({ keyId: s.oeKey.id }), 'oeRevoked')),
  owner(lookup(NAMED)),
  owner(m('members:remove', (s) => ({ memberId: s.oeNamed }), 'oeNamedRemoved')),
  owner(lookup(NAMED)),
  owner(m('members:remove', (s) => ({ memberId: s.oeMember }), 'oeMemberRemoved')),
  by('em', lookup(NAMED)),
];
