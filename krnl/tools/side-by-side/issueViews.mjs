/* issueViews: the saved views on a project's issues page. Saving one (and the plain form it is kept
   in), the list by name, saving again under a name in use, the limits on names, renaming and
   deleting, and what someone outside the workspace gets. */

import { by, idOf, m, missing, NO_PROJECT, q, signIn } from './lib.mjs';

const NO_VIEW = missing(10194);
const EMPTY = { q: '', who: 'all', folder: 'all', pins: false, stale: false, labels: [], priorities: [], statuses: [], sort: null };
const view = (v) => ({ ...EMPTY, ...v });
const SEO_HIGH = view({ labels: ['seo'], priorities: [2], statuses: ['backlog', 'todo', 'in_progress', 'in_review'], sort: { by: 'priority', dir: 'desc' } });
const save = (name, v, keep) => m('issueViews:save', (s) => ({ projectId: s.project, name, view: v }), keep, keep && idOf);

export default [
  q('issueViews:list', (s) => ({ projectId: s.project })),

  // Saved, and kept in its one plain form.
  save('SEO, high, open', SEO_HIGH, 'seo'),
  save('  Mixed   case ', view({ labels: ['SEO', 'design', 'seo', ' Ünï ', 'x'.repeat(65)], priorities: [4, 2, 2, 9, 2.5], statuses: ['done', 'todo'] })),
  save('Search', view({ q: '  launch   ' + 'x'.repeat(250), who: 'me', folder: '', pins: true })),
  save('Stale', view({ stale: true, folder: 'f'.repeat(65) })),
  save('Old shape', (({ stale, ...v }) => v)(view({ sort: { by: 'due', dir: 'asc' } }))),
  save('By title', view({ sort: { by: 'title', dir: 'desc' } })),
  save('Beta 10', SEO_HIGH),
  save('beta 2', SEO_HIGH),
  q('issueViews:list', (s) => ({ projectId: s.project })),

  // A name in use (in any case) takes the new filters and keeps its place.
  save('SEO, HIGH, OPEN', view({ pins: true })),
  q('issueViews:list', (s) => ({ projectId: s.project })),

  // Refused: no name, a long one, nothing to save, a project that is not there or is in a workspace
  // of someone else's, and arguments the validators refuse.
  save('   ', SEO_HIGH),
  save('x'.repeat(61), SEO_HIGH),
  save('x'.repeat(60), SEO_HIGH),
  save('Nothing', EMPTY),
  save('Nothing really', view({ q: '   ', labels: ['  '], priorities: [7] })),
  m('issueViews:save', () => ({ projectId: NO_PROJECT, name: 'Nowhere', view: SEO_HIGH })),
  m('issueViews:save', (s) => ({ projectId: s.ws, name: 'Not a project', view: SEO_HIGH })),
  m('issueViews:save', (s) => ({ projectId: s.project, name: 'Bad', view: view({ who: 'them' }) })),
  m('issueViews:save', (s) => ({ projectId: s.project, name: 'Bad', view: view({ statuses: ['open'] }) })),
  m('issueViews:save', (s) => ({ projectId: s.project, name: 'Bad', view: { ...SEO_HIGH, extra: 1 } })),
  q('issueViews:list', () => ({ projectId: NO_PROJECT })),
  q('issueViews:list', (s) => ({ projectId: s.project2 })),

  // Renamed, but not to a name another of mine has; its own name in another case is fine.
  m('issueViews:rename', (s) => ({ viewId: s.seo, name: '  Renamed ' })),
  m('issueViews:rename', (s) => ({ viewId: s.seo, name: 'BY TITLE' })),
  m('issueViews:rename', (s) => ({ viewId: s.seo, name: 'RENAMED' })),
  m('issueViews:rename', (s) => ({ viewId: s.seo, name: '\t' })),
  m('issueViews:rename', () => ({ viewId: NO_VIEW, name: 'Gone' })),
  m('issueViews:rename', (s) => ({ viewId: s.project, name: 'Not a view' })),
  q('issueViews:list', (s) => ({ projectId: s.project })),

  // Someone in no workspace sees, saves, renames and deletes nothing.
  signIn('out'),
  by('out', q('issueViews:list', (s) => ({ projectId: s.project }))),
  by('out', m('issueViews:save', (s) => ({ projectId: s.project, name: 'Sneaky', view: SEO_HIGH }))),
  by('out', m('issueViews:rename', (s) => ({ viewId: s.seo, name: 'Sneaky' }))),
  by('out', m('issueViews:remove', (s) => ({ viewId: s.seo }))),
  q('issueViews:list', (s) => ({ projectId: s.project })),

  // Deleted, and then there is no such view.
  m('issueViews:remove', (s) => ({ viewId: s.seo })),
  m('issueViews:remove', (s) => ({ viewId: s.seo })),
  m('issueViews:remove', () => ({ viewId: NO_VIEW })),
  q('issueViews:list', (s) => ({ projectId: s.project })),
];
