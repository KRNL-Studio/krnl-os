/* issueBulk: changing many issues at once and Undo (KOB-52), with the refusals, background jobs (KOB-153) and moving
   issues to another project. setup.mjs makes far, in the other workspace, which is skipped as one the person cannot
   edit here. Parents go last, so a parent closes together with its sub-issue. A job's progress is its starter's
   alone. A sub-issue that moves leaves its parent. Raw legacy NUL fixtures are Rust-only because hosted JSONB cannot
   hold them; the fresh controls below keep the synchronous/scheduled selector difference. */

import { by, idOf, jobs, m, q } from './lib.mjs';

/** issueBulk:update in the first workspace. */
const update = (args, keep, pick) => m('issueBulk:update', (s) => ({ workspaceId: s.ws, ...args(s) }), keep, pick);
const undo = (items) => m('issueBulk:undo', (s) => ({ workspaceId: s.ws, items: items(s) }));
const activity = (k) => q('issues:activity', (s) => ({ issueId: s[k], paginationOpts: { cursor: null, numItems: 50 } }));

export default [
  m('projects:create', (s) => ({ workspaceId: s.ws, name: 'Bulk' }), 'bulk'),
  m('issues:create', (s) => ({ projectId: s.bulk, title: 'One' }), 'b1', idOf),
  m('issues:create', (s) => ({ projectId: s.bulk, title: 'Two', labels: ['web', 'ios'] }), 'b2', idOf),
  m('issues:create', (s) => ({ projectId: s.bulk, title: 'Parent' }), 'b3', idOf),
  m('issues:create', (s) => ({ projectId: s.bulk, title: 'Child', parentId: s.b3 }), 'b4', idOf),

  // Each issue once, changed as if alone; one from another workspace is skipped.
  update(
    (s) => ({ issueIds: [s.b1, s.b2, s.b1, s.far], status: 'in_progress', priority: 2, addLabels: ['Launch'], removeLabels: ['ios'] }),
    'setUndo',
    (v) => v.undo,
  ),
  q('issues:get', (s) => ({ issueId: s.b2 })),
  activity('b1'),
  // Given to the person, who is told nothing of their own change.
  update((s) => ({ issueIds: [s.b1, s.b2], assigneeId: s.me, dueDate: '2026-12-01' }), 'mineUndo', (v) => v.undo),
  update((s) => ({ issueIds: [s.b1], assigneeId: null, dueDate: null })),
  // A parent alone is refused while its sub-issue is open, and skipped; with it, it goes last.
  update((s) => ({ issueIds: [s.b3], status: 'done' })),
  update((s) => ({ issueIds: [s.b3, s.b4], status: 'done' }), 'doneUndo', (v) => v.undo),
  q('issues:children', (s) => ({ issueId: s.b3 })),

  // Undo puts back what nobody has touched since, and keeps the rest.
  m('issues:update', (s) => ({ issueId: s.b2, priority: 1 })),
  undo((s) => s.setUndo),
  undo((s) => s.doneUndo),
  undo((s) => s.mineUndo),
  q('issues:list', (s) => ({ projectId: s.bulk, closedLimit: 200 })),
  activity('b2'),
  undo(() => []),

  // Refusals: nothing to change, a status there is not, an undo list that is not one it gave.
  update((s) => ({ issueIds: [s.b1] })),
  update((s) => ({ issueIds: [s.b1], addLabels: [], removeLabels: [] })),
  update((s) => ({ issueIds: [s.b1], status: 'blocked' })),
  update((s) => ({ issueIds: [s.b1], priority: 9 })),
  undo((s) => [{ issueId: s.b1, before: { status: 'nope', priority: 0, assigneeId: null, dueDate: null, labels: [] }, after: { status: 'todo', priority: 0, assigneeId: null, dueDate: null, labels: [] }, seen: 0 }]),
  undo((s) => [{ issueId: s.b1, before: { status: 'todo', priority: 0, labels: [] }, after: { status: 'todo', priority: 1, assigneeId: null, dueDate: null, labels: [] }, seen: 0 }]),

  // A background change and its Undo, after each has finished its scheduled work.
  m('issueBulk:start', (s) => ({ workspaceId: s.ws, issueIds: [s.b1, s.b2], priority: 3 }), 'bulkJob'),
  jobs(),
  q('issueBulk:job', (s) => ({ workspaceId: s.ws, jobId: s.bulkJob })),
  m('issueBulk:undoJob', (s) => ({ workspaceId: s.ws, jobId: s.bulkJob }), 'bulkUndoJob'),
  jobs(),
  q('issueBulk:job', (s) => ({ workspaceId: s.ws, jobId: s.bulkUndoJob })),
  m('issueBulk:start', (s) => ({ workspaceId: s.ws, issueIds: [s.b1, s.b2] })),
  by('bea', q('issueBulk:job', (s) => ({ workspaceId: s.ws, jobId: s.bulkJob }))),

  // A raw fresh selector misses synchronously, but job persistence cleans it before scheduled work.
  m('issues:create', (s) => ({ projectId: s.bulk, title: 'Fresh label handoff', labels: ['x', String.raw`literal\u0000`] }), 'freshBulkLabels', idOf),
  update((s) => ({ issueIds: [s.freshBulkLabels], removeLabels: ['x\0'] })),
  q('issues:get', (s) => ({ issueId: s.freshBulkLabels })),
  m('issueBulk:start', (s) => ({ workspaceId: s.ws, issueIds: [s.freshBulkLabels], removeLabels: ['x\0'], addLabels: ['Y\0'] }), 'freshBulkJob'),
  jobs(),
  q('issueBulk:job', (s) => ({ workspaceId: s.ws, jobId: s.freshBulkJob })),
  q('issues:get', (s) => ({ issueId: s.freshBulkLabels })),
  m('issueBulk:undoJob', (s) => ({ workspaceId: s.ws, jobId: s.freshBulkJob }), 'freshBulkUndo'),
  jobs(),
  q('issues:get', (s) => ({ issueId: s.freshBulkLabels })),
  update((s) => ({ issueIds: [s.freshBulkLabels], removeLabels: [String.raw`literal\u0000`] }), 'freshLiteralUndo', (v) => v.undo),
  undo((s) => s.freshLiteralUndo),
  q('issues:get', (s) => ({ issueId: s.freshBulkLabels })),

  // Moving issues: each once, with a new key there; one from another workspace is skipped.
  m('projects:create', (s) => ({ workspaceId: s.ws, name: 'Elsewhere' }), 'elsewhere'),
  m('issueBulk:move', (s) => ({ issueIds: [s.b1, s.b1, s.far], projectId: s.elsewhere })),
  q('issues:get', (s) => ({ issueId: s.b1 })),
  activity('b1'),
  // A sub-issue that moves leaves its parent, and both say so.
  m('issueBulk:move', (s) => ({ issueIds: [s.b4], projectId: s.elsewhere })),
  q('issues:get', (s) => ({ issueId: s.b3 })),
  activity('b3'),
  // Back again with a new number, beside one in its project already.
  m('issueBulk:move', (s) => ({ issueIds: [s.b1, s.b2], projectId: s.bulk })),
  q('issues:list', (s) => ({ projectId: s.elsewhere, closedLimit: 200 })),
  // Nothing moves into an archived project, nor from another workspace into one of the person's own there.
  m('projects:update', (s) => ({ projectId: s.elsewhere, status: 'archived' })),
  m('issueBulk:move', (s) => ({ issueIds: [s.b2], projectId: s.elsewhere })),
  m('issueBulk:move', (s) => ({ issueIds: [s.b2], projectId: s.away })),
];
