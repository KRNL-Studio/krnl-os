/* github: what the issues page and an issue ask for, with no repository connected (github.ts:96-166, 565-614,
   1352-1361). Nothing is configured on either side, so `configured` is false on both (D1). */

import { by, m, NO_PROJECT, q, signIn } from './lib.mjs';

const both = (args) => [q('github:forProject', args), q('github:proposals', args)];

export default [
  ...both((s) => ({ projectId: s.project })),
  q('github:issueLinks', (s) => ({ issueId: s.i1 })),
  // A project that is not there, an id of another table, and arguments the validator refuses.
  ...both(() => ({ projectId: NO_PROJECT })),
  ...both((s) => ({ projectId: s.ws })),
  ...both((s) => ({ projectId: s.project, extra: 1 })),
  ...both(() => ({})),
  // A member who is not an admin manages nothing; one who cannot see the issues gets null.
  signIn('gh'),
  m('rooms:createCode', (s) => ({ workspaceId: s.ws }), 'ghRoom'),
  by('gh', m('rooms:enter', (s) => ({ code: s.ghRoom.display }))),
  by('gh', q('workspaces:get', (s) => ({ workspaceId: s.ws }), 'ghMember', (v) => v.me._id)),
  ...both((s) => ({ projectId: s.project })).map((step) => by('gh', step)),
  m('members:setAccess', (s) => ({
    memberId: s.ghMember,
    perms: { chat: 'edit', issues: 'view', docs: 'edit', boards: 'edit', agents: 'edit' },
  })),
  ...both((s) => ({ projectId: s.project })).map((step) => by('gh', step)),
  m('members:setAccess', (s) => ({
    memberId: s.ghMember,
    perms: { chat: 'edit', issues: 'none', docs: 'edit', boards: 'edit', agents: 'edit' },
  })),
  ...both((s) => ({ projectId: s.project })).map((step) => by('gh', step)),
];
