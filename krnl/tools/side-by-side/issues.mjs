/* issues: making and changing them, sub-issues, assignees, earlier descriptions, "Done when" ticks,
   the board and triage, with the refusals. setup.mjs makes i1 and, in the other workspace, far.
   Raw legacy NUL fixtures are Rust-only: hosted JSONB cannot hold them. Fresh text still uses hosted cleanup. */

import { by, idOf, m, NO_FOLDER, NO_ISSUE, NO_PROJECT, q, signIn } from './lib.mjs';

/** Making issues and changing them, then reading them back. */
function basics() {
  return [
    m('issues:create', (s) => ({ projectId: s.project, title: 'Ship it', status: 'backlog', priority: 0 }), 'i2', idOf),
    m('issues:create', (s) => ({ projectId: s.project, title: 'Book the room', status: 'todo', priority: 3 }), 'i3', idOf),
    m('issues:update', (s) => ({ issueId: s.i1, status: 'in_progress' })),
    m('issues:update', (s) => ({ issueId: s.i1, priority: 1 })),
    m('issues:update', (s) => ({ issueId: s.i2, title: 'Ship it on Friday' })),
    m('issues:comment', (s) => ({ issueId: s.i1, body: 'Looks good to me' })),
    m('issues:update', (s) => ({ issueId: s.i3, status: 'done' })),
    q('issues:list', (s) => ({ projectId: s.project, closedLimit: 200 })),
    q('issues:get', (s) => ({ issueId: s.i1 })),
    q('issues:activity', (s) => ({ issueId: s.i1, paginationOpts: { cursor: null, numItems: 50 } })),
    // Fresh description cleanup, captured clean history and literal escape text.
    m('issues:create', (s) => ({ projectId: s.project, title: 'Fresh history', description: 'A\0B' }), 'freshHistory', idOf),
    m('issues:update', (s) => ({ issueId: s.freshHistory, description: 'C\0D', descriptionRevision: 0 })),
    q('issues:get', (s) => ({ issueId: s.freshHistory })),
    q('issues:descriptionHistory', (s) => ({ issueId: s.freshHistory })),
    m('issues:update', (s) => ({ issueId: s.freshHistory, description: String.raw`literal\u0000` })),
    q('issues:get', (s) => ({ issueId: s.freshHistory })),
    q('issues:descriptionHistory', (s) => ({ issueId: s.freshHistory })),
    // A well-formed id from another database.
    m('issues:update', () => ({ issueId: 'k17fnzcp53v1ngh3aq3nt2qbqdeh0bw1', status: 'done' })),
  ];
}

/** Sub-issues, assignees, earlier descriptions and "Done when" ticks. */
function family() {
  const get = (k) => q('issues:get', (s) => ({ issueId: s[k] }));
  const activity = (k) => q('issues:activity', (s) => ({ issueId: s[k], paginationOpts: { cursor: null, numItems: 50 } }));
  const tick = (k, index, text, done, ref) => m('issues:check', (s) => ({ issueId: s[k], index, text, done, ...(ref !== undefined ? { ref } : {}) }));
  return [
    m('projects:create', (s) => ({ workspaceId: s.ws, name: 'Board' }), 'board'),
    m('issues:create', (s) => ({ projectId: s.board, title: 'Parent', description: 'Intro\n\nDone when:\n- one\n- two\n- three' }), 'P', idOf),
    m('issues:create', (s) => ({ projectId: s.board, title: 'Child one', parentId: s.P, assigneeId: s.me }), 'C1', idOf),
    m('issues:create', (s) => ({ projectId: s.board, title: 'Child two', parentId: s.P, status: 'in_progress' }), 'C2', idOf),
    m('issues:create', (s) => ({ projectId: s.board, title: 'Another parent' }), 'Q', idOf),
    m('issues:create', (s) => ({ projectId: s.board, title: 'Grandchild', parentId: s.C1 })),
    q('issues:children', (s) => ({ issueId: s.P })),
    q('issues:children', (s) => ({ issueId: s.C1 })),
    // My issues: the open ones given to me, across projects.
    q('issues:mine', (s) => ({ workspaceId: s.ws })),
    m('issues:update', (s) => ({ issueId: s.Q, assigneeId: s.me })),
    m('issues:update', (s) => ({ issueId: s.C1, status: 'done' })),
    q('issues:mine', (s) => ({ workspaceId: s.ws })),
    m('issues:update', (s) => ({ issueId: s.C1, status: 'todo' })),
    q('issues:mine', (s) => ({ workspaceId: s.ws, extra: true })),
    q('issues:children', () => ({ issueId: NO_ISSUE })),
    q('issues:parentChoices', (s) => ({ issueId: s.C1 })),
    q('issues:parentChoices', (s) => ({ issueId: s.P })),
    q('issues:parentChoices', () => ({ issueId: NO_ISSUE })),
    get('P'),
    m('issues:update', (s) => ({ issueId: s.C2, parentId: null })),
    q('issues:children', (s) => ({ issueId: s.P })),
    m('issues:update', (s) => ({ issueId: s.C2, parentId: s.Q })),
    m('issues:update', (s) => ({ issueId: s.C2, parentId: s.P })),
    m('issues:update', (s) => ({ issueId: s.P, parentId: s.C1 })),
    m('issues:update', (s) => ({ issueId: s.C1, parentId: s.C1 })),
    m('issues:update', (s) => ({ issueId: s.Q, parentId: s.C1 })),
    m('issues:update', () => ({ issueId: NO_ISSUE, parentId: null })),
    m('issues:update', (s) => ({ issueId: s.C1, parentId: NO_ISSUE })),
    m('issues:update', (s) => ({ issueId: s.C1, parentId: s.far })),
    m('issues:update', (s) => ({ issueId: s.P, status: 'done' })),
    q('issues:children', (s) => ({ issueId: s.P })),
    get('P'),
    get('C2'),
    activity('P'),
    activity('Q'),
    // Whom an issue can be given to.
    q('issues:assignable', (s) => ({ projectId: s.board })),
    q('issues:assignable', (s) => ({ projectId: s.board, folderId: NO_FOLDER })),
    q('issues:assignable', () => ({ projectId: NO_PROJECT })),
    q('issues:assignable', (s) => ({ projectId: s.away })),
    // A description edit, then its history.
    q('issues:descriptionHistory', (s) => ({ issueId: s.P })),
    m('issues:update', (s) => ({ issueId: s.P, description: 'Intro\n\nDone when:\n- one\n- two, reworded\n- three' })),
    q('issues:descriptionHistory', (s) => ({ issueId: s.P })),
    m('issues:update', (s) => ({ issueId: s.P, description: 'Stale', descriptionRevision: 0 })),
    m('issues:update', (s) => ({ issueId: s.P, description: 'Intro, longer\n\nDone when:\n- one\n- two, reworded\n- three', descriptionRevision: 1 })),
    m('issues:update', (s) => ({ issueId: s.P, description: 'Intro, longer\n\nDone when:\n- one\n- two, reworded\n- three' })),
    q('issues:descriptionHistory', (s) => ({ issueId: s.P })),
    q('issues:descriptionHistory', () => ({ issueId: NO_ISSUE })),
    get('P'),
    // Ticks.
    tick('P', 0, 'one', true),
    tick('P', 0, 'one', true),
    tick('P', 0, 'one', true, 'PR #12'),
    tick('P', 0, 'one', true),
    tick('P', 0, 'one', true, '   '),
    tick('P', 2, 'three', true),
    get('P'),
    tick('P', 2, 'three', false),
    tick('P', 2, 'three', false),
    tick('P', 1, 'one', true),
    tick('P', 9, 'nine', true),
    tick('Q', 0, 'one', true),
    m('issues:check', () => ({ issueId: NO_ISSUE, index: 0, text: 'one', done: true })),
    tick('P', 1, 'two, reworded', true, 'x'.repeat(320)),
    m('issues:update', (s) => ({ issueId: s.P, description: 'Intro\n\nDone when:\n- two, reworded\n- three\n- four' })),
    get('P'),
    activity('P'),
    q('issues:descriptionHistory', (s) => ({ issueId: s.P })),
    // Items quoted long, items over two lines, and Windows line endings (which today's backend reads as no list).
    m('issues:create', (s) => ({ projectId: s.board, title: 'Long list', description: `Done when\n- ${'w'.repeat(130)}\n- second item\n  continues here\n- *third*` }), 'L', idOf),
    tick('L', 0, 'w'.repeat(130), true),
    tick('L', 1, 'second item', true),
    tick('L', 1, 'second item\ncontinues here', true),
    tick('L', 2, '*third*', true, ' https://example.test/pull/7 '),
    get('L'),
    activity('L'),
    m('issues:create', (s) => ({ projectId: s.board, title: 'Windows list', description: 'Done when\r\n- one\r\n- two' }), 'R', idOf),
    tick('R', 0, 'one', true),
    // Only the latest 50 earlier descriptions are kept.
    ...Array.from({ length: 53 }, (_, i) => m('issues:update', (s) => ({ issueId: s.Q, description: `Draft ${i + 1}` }))),
    q('issues:descriptionHistory', (s) => ({ issueId: s.Q })),
    get('Q'),
    // Bad arguments.
    m('issues:check', (s) => ({ issueId: s.P, index: '0', text: 'one', done: true })),
    q('issues:children', (s) => ({ issueId: s.channel })),
    q('issues:assignable', (s) => ({ projectId: s.board, extra: true })),
  ];
}

/** The board: drops between cards and between columns, a renumbered column, and the refusals. */
function board() {
  const make = (k, title, status) => m('issues:create', (s) => ({ projectId: s.board, title, ...(status ? { status } : {}) }), k, idOf);
  const move = (k, status, place = {}) =>
    m('issues:move', (s) => ({ issueId: s[k], status, ...Object.fromEntries(Object.entries(place).map(([at, id]) => [at, s[id] ?? id])) }));
  const list = q('issues:list', (s) => ({ projectId: s.board, closedLimit: 200 }));
  // Drops into one gap, alternately, until halving runs out of room and the column is renumbered.
  // The board is read twice on the way, while ranks carry long fractions.
  const squeeze = [];
  for (let i = 0; i < 56; i++) {
    squeeze.push(move(i % 2 ? 'E' : 'D', 'todo', { before: 'C' }));
    if (i === 23 || i === 46) squeeze.push(list);
  }
  return [
    make('A', 'Card A'),
    make('B', 'Card B'),
    make('C', 'Card C'),
    make('D', 'Card D', 'backlog'),
    make('E', 'Card E', 'backlog'),
    list,
    move('D', 'todo', { before: 'A' }),
    move('E', 'in_progress'),
    move('E', 'todo', { after: 'A' }),
    move('B', 'todo', { before: 'C' }),
    move('A', 'todo', { before: 'E' }),
    move('A', 'todo'),
    move('C', 'in_review', { after: 'C2' }),
    move('C', 'in_review'),
    move('C', 'todo', { after: 'D' }),
    list,
    move('A', 'todo', { before: 'A' }),
    move('A', 'todo', { before: 'D', after: 'B' }),
    move('A', 'backlog', { before: 'D' }),
    move('A', 'todo', { before: 'i3' }),
    move('A', 'todo', { after: 'far' }),
    move('P', 'done'),
    move('A', 'todo', { before: NO_ISSUE }),
    m('issues:move', () => ({ issueId: NO_ISSUE, status: 'todo' })),
    m('issues:move', (s) => ({ issueId: s.A, status: 'later' })),
    move('A', 'done', { after: 'C2' }),
    move('A', 'done'),
    move('B', 'done', { after: 'A' }),
    list,
    ...squeeze,
    list,
    q('issues:get', (s) => ({ issueId: s.D })),
    q('issues:activity', (s) => ({ issueId: s.D, paginationOpts: { cursor: null, numItems: 50 } })),
  ];
}

/** Triage: accepting, closing as a duplicate and declining, with findings beneath. */
function triage() {
  const make = (k, title, extra = {}) =>
    m('issues:create', (s) => ({ projectId: s.board, title, ...Object.fromEntries(Object.entries(extra).map(([f, v]) => [f, s[v] ?? v])) }), k, idOf);
  const decide = (k, args) => m('issues:triage', (s) => ({ issueId: s[k], ...Object.fromEntries(Object.entries(args).map(([f, v]) => [f, s[v] ?? v])) }));
  const get = (k) => q('issues:get', (s) => ({ issueId: s[k] }));
  const activity = (k) => q('issues:activity', (s) => ({ issueId: s[k], paginationOpts: { cursor: null, numItems: 50 } }));
  return [
    make('T', 'Finding', { status: 'triage' }),
    make('U', 'Under the finding', { parentId: 'T' }),
    q('issues:list', (s) => ({ projectId: s.board, closedLimit: 200 })),
    decide('T', { decision: 'accept', status: 'backlog' }),
    get('T'),
    get('U'),
    decide('T', { decision: 'accept' }),
    make('X', 'A copy', { status: 'triage' }),
    decide('X', { decision: 'duplicate' }),
    decide('X', { decision: 'duplicate', duplicateOf: 'X' }),
    decide('X', { decision: 'duplicate', duplicateOf: NO_ISSUE }),
    decide('X', { decision: 'duplicate', duplicateOf: 'far' }),
    decide('X', { decision: 'duplicate', duplicateOf: 'P' }),
    get('X'),
    activity('X'),
    activity('P'),
    make('Y', 'Not for us', { status: 'triage' }),
    make('Y1', 'Under it', { parentId: 'Y' }),
    decide('Y', { decision: 'duplicate', duplicateOf: 'P' }),
    decide('Y', { decision: 'decline' }),
    decide('Y', { decision: 'decline', reason: '   ' }),
    decide('Y', { decision: 'decline', reason: '  Out of scope for the launch  ' }),
    get('Y'),
    get('Y1'),
    activity('Y'),
    activity('Y1'),
    make('Z', 'Started under triage', { status: 'triage' }),
    make('Z1', 'Already going', { parentId: 'Z', status: 'in_progress' }),
    decide('Z', { decision: 'decline', reason: 'r'.repeat(600) }),
    get('Z'),
    get('Z1'),
    make('W', 'One more', { status: 'triage' }),
    make('W1', 'Going too', { parentId: 'W', status: 'in_progress' }),
    decide('W', { decision: 'duplicate', duplicateOf: 'Q' }),
    get('W'),
    get('W1'),
    activity('Q'),
    m('issues:triage', () => ({ issueId: NO_ISSUE, decision: 'accept' })),
    decide('T', { decision: 'maybe' }),
    decide('T', { decision: 'accept', status: 'done' }),
    // A card dragged into Triage waits there like a finding.
    m('issues:move', (s) => ({ issueId: s.E, status: 'triage' })),
    decide('E', { decision: 'accept', status: 'todo' }),
    get('E'),
    activity('E'),
    q('issues:children', (s) => ({ issueId: s.T })),
    q('issues:parentChoices', (s) => ({ issueId: s.U })),
    q('issues:list', (s) => ({ projectId: s.board, closedLimit: 200 })),
  ];
}

/** Someone in no workspace sees none of its issues and changes none. */
function outsider() {
  return [
    signIn('out'),
    by('out', q('issues:get', (s) => ({ issueId: s.i1 }))),
    by('out', q('issues:list', (s) => ({ projectId: s.project, closedLimit: 200 }))),
    by('out', q('issues:mine', (s) => ({ workspaceId: s.ws }))),
    by('out', q('issues:children', (s) => ({ issueId: s.i1 }))),
    by('out', q('issues:assignable', (s) => ({ projectId: s.project }))),
    by('out', m('issues:create', (s) => ({ projectId: s.project, title: 'Not yours' }))),
    by('out', m('issues:update', (s) => ({ issueId: s.i1, status: 'done' }))),
    by('out', m('issues:comment', (s) => ({ issueId: s.i1, body: 'hello' }))),
  ];
}

export default [...basics(), ...family(), ...board(), ...triage(), ...outsider()];
