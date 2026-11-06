/* duplicates: issues:duplicateChoices, the open issues a finding in Triage could be a duplicate of,
   likeliest first by title (lib/duplicates.ts). Closed issues, the finding's own sub-issues and other
   projects' issues are left out; equally alike ones keep the walk's order (newest first). Then what
   a missing issue, another workspace's issue, a refused argument and someone outside get. */

import { by, idOf, m, NO_ISSUE, q, signIn } from './lib.mjs';

const make = (title, keep, more = () => ({})) =>
  m('issues:create', (s) => ({ projectId: s.dupes, title, ...more(s) }), keep, keep && idOf);
const choices = (k) => q('issues:duplicateChoices', (s) => ({ issueId: s[k] }));
const close = (k, status) => m('issues:update', (s) => ({ issueId: s[k], status }));

export default [
  m('projects:create', (s) => ({ workspaceId: s.ws, name: 'Dupes' }), 'dupes'),
  make('Export boards to PDF', 'F'),
  make('Export the boards as PDF files', 'A'),
  make('Boards export', 'B'),
  make('Export pages to PDF'),
  make('Login page broken'),
  make('Boards: export!', 'B2'),
  make('Export boards to PDF', 'done'),
  make('PDF export of boards', 'canceled'),
  make('Export boards to PDF, part two', 'G', (s) => ({ parentId: s.F })),
  m('issues:create', (s) => ({ projectId: s.project, title: 'Export boards to PDF' })),
  close('done', 'done'),
  close('canceled', 'canceled'),

  choices('F'),
  choices('A'),
  choices('G'),
  // Closing one takes it out.
  close('A', 'done'),
  choices('F'),

  q('issues:duplicateChoices', () => ({ issueId: NO_ISSUE })),
  q('issues:duplicateChoices', (s) => ({ issueId: s.far })),
  q('issues:duplicateChoices', (s) => ({ issueId: s.dupes })),
  q('issues:duplicateChoices', (s) => ({ issueId: s.F, extra: true })),

  // Someone in no workspace is offered nothing.
  signIn('out'),
  by('out', choices('F')),
];
