/* Project rules only: the shared workspace's rules stay empty for later scripts. The workspace
   save path is covered by workingRules.test.ts:95's Rust port. All kept parents are created by
   the owner with valid arguments; the room admits the second person as an ordinary member. */
import { agent, by, m, mayFail, missing, q, signIn } from './lib.mjs';
const get = () => q('workingRules:get', (s) => ({ workspaceId: s.ws, projectId: s.rulesProject }));
const save = (text, expectedRevision) => m('workingRules:save', (s) => ({ workspaceId: s.ws, projectId: s.rulesProject, text, expectedRevision }));
const review = (maxRounds, blocking, expectedRevision) => m('workingRules:saveReview', (s) => ({ workspaceId: s.ws, projectId: s.rulesProject, maxRounds, blocking, expectedRevision }));
export default [
  mayFail(m('keys:create', (s) => ({ workspaceId: s.ws, label: 'Working rules' }), 'rulesKey', (v) => v.key)),
  m('projects:create', (s) => ({ workspaceId: s.ws, name: 'Working rules' }), 'rulesProject'),
  q('workingRules:get', (s) => ({ workspaceId: s.ws })), get(),
  save(' Plain British English. ', 0), get(),
  save('Plain British English.\n', 1), get(), // No change, still revision 1.
  save('Stale', 0), save('x'.repeat(4001), 1),
  review(0, [], 1), review(11, [], 1), review(1.5, [], 1),
  review(2, Array.from({ length: 11 }, (_, i) => String(i)), 1),
  review(2, ['x'.repeat(201)], 1),
  review(1, ['data loss', ' data loss ', 'security'], 1), get(), // Revision 2.
  review(2, [], 1),
  m('workingRules:save', (s) => ({ workspaceId: s.ws, projectId: missing(10012), text: 'x', expectedRevision: 0 })),
  m('workingRules:saveReview', (s) => ({ workspaceId: s.ws, projectId: missing(10012), maxRounds: 2, blocking: [], expectedRevision: 0 })),
  // signIn keeps users:ensure's id, independent of all earlier scripts' people.
  signIn('rul'),
  m('rooms:createCode', (s) => ({ workspaceId: s.ws }), 'rulesRoom'),
  by('rul', m('rooms:enter', (s) => ({ code: s.rulesRoom.display }))),
  by('rul', get()),
  by('rul', save('Mine', 2)), by('rul', review(2, [], 2)),
  // This key has one name, and project_update refuses rules before any other project changes.
  agent('project_update', (s) => ({ key: s.rulesKey, agent: 'rules@side', args: { project: 'Working rules', rules: 'Mine' } })),
];
