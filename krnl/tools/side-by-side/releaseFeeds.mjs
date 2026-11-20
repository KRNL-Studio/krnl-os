/* releaseFeeds: list, set and retry where they answer before a repository is connected, on a project made
   here. Both backends must run unconfigured (no WHAT_CHANGED_ENCRYPTION_KEY, D5), so no product is linked
   and no repository is connected: GitHub's App and what changed? would be needed. A linked product with
   a connected repository, the changes it sends and its tries are covered by the Rust tests
   (release_feeds/tests.rs). The forward and sweep jobs are internal: no call reaches them. */
import { by, m, missing, NO_PROJECT, q, signIn } from './lib.mjs';

const NO_REPO = missing(10181);
/** The args `more(state)` gives, for the project made here. */
const on = (more = () => ({})) => (s) => ({ projectId: s.rfProject, productId: 'prod_side', ...more(s) });
const perms = (issues, docs) => ({ chat: 'none', boards: 'none', agents: 'none', issues, docs });

export default [
  m('projects:create', (s) => ({ workspaceId: s.ws, name: 'Release feeds side' }), 'rfProject'),
  // No product linked: nothing to list, and nothing to choose or send again.
  q('releaseFeeds:list', on()),
  q('releaseFeeds:list', () => ({ projectId: NO_PROJECT, productId: 'prod_side' })),
  q('releaseFeeds:list', (s) => ({ projectId: s.ws, productId: 'prod_side' })),
  ...['pulls', 'pushes', 'off'].map((mode) => m('releaseFeeds:set', on(() => ({ githubRepoId: NO_REPO, mode })))),
  m('releaseFeeds:set', on(() => ({ githubRepoId: NO_REPO, mode: 'all' }))),
  m('releaseFeeds:set', on((s) => ({ githubRepoId: s.rfProject, mode: 'pulls' }))),
  m('releaseFeeds:set', () => ({ projectId: NO_PROJECT, productId: 'prod_side', githubRepoId: NO_REPO, mode: 'pulls' })),
  m('releaseFeeds:retry', on(() => ({ githubRepoId: NO_REPO }))),
  m('releaseFeeds:retry', () => ({ projectId: NO_PROJECT, productId: 'prod_side', githubRepoId: NO_REPO })),
  m('releaseFeeds:retry', on(() => ({ githubRepoId: NO_REPO, mode: 'pulls' }))),
  // Someone who can edit the project but not manage its links.
  signIn('rfedit'),
  m('rooms:createCode', (s) => ({ workspaceId: s.ws, projectId: s.rfProject, role: 'member', perms: perms('edit', 'edit') }), 'rfRoom'),
  by('rfedit', m('rooms:enter', (s) => ({ code: s.rfRoom.display }))),
  by('rfedit', q('releaseFeeds:list', on())),
  by('rfedit', m('releaseFeeds:set', on(() => ({ githubRepoId: NO_REPO, mode: 'pulls' })))),
  by('rfedit', m('releaseFeeds:retry', on(() => ({ githubRepoId: NO_REPO })))),
  // Someone who is not in the workspace reads nothing.
  signIn('rfout'),
  by('rfout', q('releaseFeeds:list', on())),
  by('rfout', m('releaseFeeds:set', on(() => ({ githubRepoId: NO_REPO, mode: 'pulls' })))),
];
