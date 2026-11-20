/* github: what the issues page and an issue ask for, with no repository connected (github.ts:96-166, 565-614,
   1352-1361), and the actions that ask GitHub (github.ts:247-326, 721-773, 858-884). Nothing is configured on either
   side, so `configured` is false on both and every action that asks GitHub says it is not set up here (D1). */

import { agent, by, m, missing, NO_PROJECT, q, signIn, step } from './lib.mjs';

const NO_REPO = missing(10181);
const act = (path, args) => step('action', path, args);
const tool = (action, args) =>
  agent(action, (s) => ({ key: s.ghaKey.key, agent: 'codex@gha', args: args(s) }), undefined, (value) => value.result);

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
  // The actions that ask GitHub, as the owner, then as the member: not set up here comes first, then the validator.
  ...[undefined, 'gh'].flatMap((who) =>
    [
      act('github:availableRepos', (s) => ({ projectId: s.project })),
      act('github:availableRepos', () => ({ projectId: NO_PROJECT })),
      act('github:availableRepos', (s) => ({ projectId: s.ws })),
      act('github:linkRepo', (s) => ({ projectId: s.project, installationId: 77, repoId: 501 })),
      act('github:linkRepo', (s) => ({ projectId: s.project, installationId: 77 })),
      act('github:linkRepo', (s) => ({ projectId: s.project, installationId: '77', repoId: 501 })),
      act('github:importIssues', () => ({ id: NO_REPO })),
      act('github:importIssues', (s) => ({ id: s.project })),
      act('github:importIssues', () => ({})),
    ].map((call) => (who ? by(who, call) : call)),
  ),
  // The agent forms: the project and repository named come first, then who decides, then not set up here.
  m('keys:create', (s) => ({ workspaceId: s.ws, label: 'Github actions' }), 'ghaKey'),
  tool('checkin', () => ({})),
  ...['github_repos', 'github_link', 'github_import_issues'].flatMap((action) => [
    tool(action, () => ({})),
    tool(action, () => ({ project: '  ' })),
    tool(action, () => ({ project: 3 })),
    tool(action, () => ({ project: 'Absent github project' })),
    tool(action, () => ({ project: NO_PROJECT, repo: 'krnl/atlas' })),
    tool(action, (s) => ({ project: s.project })),
    tool(action, (s) => ({ project: s.project, repo: 'krnl' })),
    tool(action, (s) => ({ project: s.project, repo: ' krnl/atlas ' })),
    tool(action, (s) => ({ project: s.away, repo: 'krnl/atlas' })),
  ]),
  m('keys:revoke', (s) => ({ keyId: s.ghaKey.id })),
  tool('github_repos', (s) => ({ project: s.project })),
];
