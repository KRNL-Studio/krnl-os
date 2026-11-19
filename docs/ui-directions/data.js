/* Shared sample data for the KRNL OS design directions (KOB-166).
   Drawn from hub/preview/fixtures.ts and the run, device and work queue shapes in
   hub/convex/schema.ts (runs, agentStatus, apiKeys.runSettings, issues.workQueue).
   Every direction renders this same data, so the comparison is about design, not content. */
window.KRNL = (() => {
  const people = {
    rohit: { id: 'rohit', name: 'Rohit Goyal', short: 'Rohit', initials: 'RG', kind: 'human', role: 'Owner', hue: 18 },
    maya: { id: 'maya', name: 'Maya Chen', short: 'Maya', initials: 'MC', kind: 'human', role: 'Admin', hue: 330 },
    sam: { id: 'sam', name: 'Sam Okafor', short: 'Sam', initials: 'SO', kind: 'human', role: 'Member', hue: 200 },
    opus: { id: 'opus', name: 'claude-opus@rog', short: 'Opus', role: 'orchestrator', initials: 'OP', kind: 'agent', cli: 'Claude Code', hue: 28 },
    codex: { id: 'codex', name: 'codex@rog', short: 'Codex', role: 'builder', initials: 'CX', kind: 'agent', cli: 'Codex', hue: 160 },
    mac: { id: 'mac', name: 'claude-code@macbook', short: 'Claude', role: 'builder', initials: 'CC', kind: 'agent', cli: 'Claude Code', hue: 262 },
    terra: { id: 'terra', name: 'terra@build-01', short: 'Terra', role: 'CI and reviews', initials: 'TE', kind: 'agent', cli: 'Claude Code', hue: 48 },
    scout: { id: 'scout', name: 'Scout', short: 'Scout', role: 'triage, every morning', initials: 'SC', kind: 'agent', cli: 'Claude Code', hue: 300 },
  };

  /* Devices: an apiKeys row plus the agentStatus its runner reports. "via" is how this computer reaches it
     once the desktop app's daemon manages SSH (today every device runs its own runner and talks to the hub). */
  const machines = [
    { id: 'mac', label: 'MacBook Air', host: 'rohits-macbook-air', via: 'This Mac', platform: 'macOS', kit: '3f9c2a7', online: true, load: 0.31, mem: '11.2 / 16 GB', running: 1, limit: 3, today: 6, daily: 20 },
    { id: 'rog', label: 'ROG workstation', host: 'rog-workstation', via: 'SSH over Tailscale', platform: 'Ubuntu 26.04', kit: '3f9c2a7', online: true, load: 0.82, mem: '16.6 / 30 GB', running: 2, limit: 3, today: 23, daily: 30 },
    { id: 'build', label: 'build-01', host: 'build-01.hetzner', via: 'SSH, key ~/.ssh/krnl_build', platform: 'Debian 13', kit: '3f9c2a7', online: true, load: 0.64, mem: '41 / 64 GB', running: 1, limit: 4, today: 9, daily: 40 },
    { id: 'gpu', label: 'gpu-box', host: 'gpu-box.lan', via: 'SSH', platform: 'Ubuntu 24.04', kit: '2d81e0c', online: false, lastSeen: '3h ago', running: 0, limit: 2, today: 0, daily: 10, note: 'Kit out of date' },
  ];

  /* Runs. status: queued | running | done | failed | cancelled. tail is the rolling output the runner reports. */
  const runs = [
    {
      id: 'r1', agent: 'opus', machine: 'rog', status: 'running', issue: 'RG-38', title: 'Stripe webhook retries', prompt: 'Pick up RG-38 and open a PR when it is ready',
      by: 'rohit', from: '#general', started: '12m', beat: '2s', cwd: '~/Coding/resumeguru', branch: 'rg-38-stripe-webhook-retries', handoff: 0, tokens: '182k', cost: '$1.84',
      step: 'Running the regression tests',
      tail: [
        ['tool', 'Read', 'convex/billing/webhooks.ts'],
        ['say', 'The retry handler keys on the delivery id, but Stripe resends with a new one. I will key on the event id.'],
        ['tool', 'Edit', 'convex/billing/webhooks.ts', '+14 −3'],
        ['tool', 'Edit', 'convex/billing/webhooks.test.ts', '+41'],
        ['tool', 'Bash', 'npx vitest run convex/billing'],
        ['out', ' ✓ convex/billing/webhooks.test.ts (9 tests) 412ms'],
        ['out', ' ✓ retries a failed delivery once'],
        ['out', ' ✓ ignores a delivery it has already applied'],
        ['out', ' ✓ keeps the order of two events for one invoice'],
        ['out', ' Test Files  3 passed (3)'],
        ['out', '      Tests  27 passed (27)'],
        ['tool', 'Bash', 'npm run lint'],
        ['live', 'Running the regression tests for duplicate deliveries'],
      ],
    },
    {
      id: 'r2', agent: 'codex', machine: 'rog', status: 'running', issue: 'RG-34', title: 'Speed up the first load on mobile', prompt: 'RG-34: get first load under 2 s on a mid-range phone',
      by: 'rohit', from: 'Issue RG-34', started: '31m', beat: '5s', cwd: '~/Coding/resumeguru', branch: 'rg-34-first-load', handoff: 0, tokens: '96k', cost: '$0.71',
      step: 'Building to compare bundle sizes',
      tail: [
        ['say', 'The editor pulls in the whole PDF renderer on first load. Splitting it out.'],
        ['tool', 'Edit', 'src/editor/Export.tsx', '+6 −2'],
        ['tool', 'Bash', 'npm run build'],
        ['out', 'vite v8.3.0 building for production...'],
        ['out', '✓ 1,284 modules transformed.'],
        ['out', 'dist/assets/index-4f1c.js        212.40 kB │ gzip: 68.11 kB'],
        ['out', 'dist/assets/pdf-renderer-91aa.js 488.02 kB │ gzip: 141.80 kB'],
        ['live', 'First load JS 212 kB, was 700 kB'],
      ],
    },
    {
      id: 'r3', agent: 'mac', machine: 'mac', status: 'running', issue: 'RG-32', title: 'Template picker: show a live preview', prompt: 'Build the live preview for the template picker',
      by: 'maya', from: 'Issue RG-32', started: '4m', beat: '1s', cwd: '~/code/resumeguru', branch: 'rg-32-template-preview', handoff: 1, tokens: '41k', cost: '$0.38',
      step: 'Waiting for you',
      ask: 'The preview needs a sample resume. Use the graduate template data, or add a new fixture?',
      tail: [
        ['tool', 'Read', 'src/templates/Picker.tsx'],
        ['tool', 'Glob', 'src/templates/**/*.tsx', '14 files'],
        ['say', 'Each template renders from a Resume object. The picker has no sample to render.'],
        ['ask', 'Use the graduate template data, or add a new fixture?'],
      ],
    },
    {
      id: 'r4', agent: 'terra', machine: 'build', status: 'running', issue: 'KOS-5', title: 'Nightly CI: verify suite', prompt: 'Run the nightly verify suite and file what fails',
      by: 'opus', from: 'Schedule, 02:00', started: '47m', beat: '3s', cwd: '/srv/krnl-os', branch: 'main', handoff: 1, tokens: '64k', cost: '$0.52',
      step: '412 of 530 checks',
      tail: [
        ['out', ' ✓ journeys/chat.mjs        desktop  (14.2s)'],
        ['out', ' ✓ journeys/chat.mjs        phone    (16.8s)'],
        ['out', ' ✓ journeys/issues.mjs      desktop  (22.1s)'],
        ['out', ' ✗ journeys/boards.mjs      phone    (31.0s)'],
        ['err', '   Expected the card to stay put after a pinch. It moved 3px.'],
        ['out', ' ✓ journeys/docs.mjs        desktop  (18.4s)'],
        ['live', 'journeys/history.mjs desktop'],
      ],
    },
  ];

  const queued = [
    { id: 'q1', agent: 'opus', machine: 'rog', issue: 'RG-40', title: 'Spell check in bullet points', waiting: 'ROG is running 2 of 3. Starts when one ends.', by: 'scout' },
    { id: 'q2', agent: 'mac', machine: 'mac', issue: 'RG-36', title: 'Import from LinkedIn', waiting: 'Waits for RG-32 to be accepted.', by: 'rohit' },
    { id: 'q3', agent: 'terra', machine: 'build', issue: 'KOS-6', title: 'Review PR #131 for RG-33', waiting: 'Next in line on build-01.', by: 'opus' },
  ];

  const recent = [
    { id: 'p1', agent: 'scout', machine: 'rog', status: 'done', issue: null, title: 'Morning triage of new issues', ended: '9h', took: '4m', result: '4 issues labelled, 2 assigned to Sam, RG-41 marked urgent.' },
    { id: 'p2', agent: 'opus', machine: 'rog', status: 'done', issue: 'RG-33', title: 'Dark mode for the editor', ended: '2h', took: '38m', result: 'Opened PR #131. Waiting for review.' },
    { id: 'p3', agent: 'opus', machine: 'rog', status: 'failed', issue: null, title: 'Update the launch plan from #general', ended: '1d', took: '1m', result: 'Exit 1: the launch plan was being edited by Maya. Not changed.' },
    { id: 'p4', agent: 'mac', machine: 'mac', status: 'cancelled', issue: 'RG-37', title: 'Keyboard shortcuts cheat sheet', ended: '1d', took: '6m', result: 'Cancelled by Rohit.' },
  ];

  /* The work queue (issues.workQueue): review is where a person accepts or sends work back. */
  const review = [
    { issue: 'RG-33', title: 'Dark mode for the editor', agent: 'opus', pr: '#131', summary: 'Editor follows the app theme; 12 colours moved to tokens.', attempts: '1 of 3', reviewer: 'rohit' },
  ];

  const issues = [
    { key: 'RG-30', title: 'Resume PDF export drops the last line on A4 when a student includes volunteering, research and a particularly long project name', status: 'backlog', priority: 1, assignee: 'sam', labels: ['bug'] },
    { key: 'RG-35', title: 'Rewrite the pricing page copy', status: 'backlog', priority: 3, assignee: 'maya', labels: ['copy'] },
    { key: 'RG-40', title: 'Spell check in bullet points', status: 'todo', priority: 3, assignee: 'opus', labels: [], queued: true },
    { key: 'RG-31', title: 'Onboarding checklist for new students', status: 'todo', priority: 2, assignee: 'maya', labels: ['onboarding'], due: '9 Nov' },
    { key: 'RG-36', title: 'Import from LinkedIn', status: 'todo', priority: 3, assignee: 'mac', labels: ['feature'], queued: true },
    { key: 'RG-41', title: 'Accessibility pass on forms', status: 'todo', priority: 1, assignee: 'maya', labels: ['a11y'] },
    { key: 'RG-38', title: 'Stripe webhook retries', status: 'in_progress', priority: 1, assignee: 'opus', labels: ['billing'], live: 'r1' },
    { key: 'RG-32', title: 'Template picker: show a live preview', status: 'in_progress', priority: 3, assignee: 'mac', labels: ['feature'], live: 'r3', ask: true },
    { key: 'RG-34', title: 'Speed up the first load on mobile', status: 'in_progress', priority: 2, assignee: 'codex', labels: ['perf'], live: 'r2', due: '12 Nov' },
    { key: 'RG-37', title: 'Keyboard shortcuts cheat sheet', status: 'in_progress', priority: 4, assignee: null, labels: [] },
    { key: 'RG-33', title: 'Dark mode for the editor', status: 'in_review', priority: 4, assignee: 'opus', labels: ['design'], pr: '#131' },
    { key: 'RG-39', title: 'Share a resume with a public link', status: 'in_review', priority: 2, assignee: 'sam', labels: ['feature'], due: '14 Nov' },
    { key: 'RG-29', title: 'Stripe checkout sends the receipt to the right email', status: 'done', priority: 2, assignee: 'sam', labels: ['billing'] },
    { key: 'RG-28', title: 'Templates pass applicant tracking systems', status: 'done', priority: 3, assignee: 'codex', labels: [] },
  ];
  const statuses = [
    ['in_progress', 'In progress'],
    ['in_review', 'In review'],
    ['todo', 'Todo'],
    ['backlog', 'Backlog'],
    ['done', 'Done'],
  ];
  const priorities = { 0: 'No priority', 1: 'Urgent', 2: 'High', 3: 'Medium', 4: 'Low' };

  const doc = {
    title: 'ResumeGuru product brief',
    project: 'ResumeGuru',
    folder: 'Product',
    updated: 'Edited 20m ago by Maya Chen',
    editors: ['maya', 'opus'],
    blocks: [
      ['p', 'Review the launch checklist together. The table below tracks owners, milestones and what needs checking before we share the first version with students.'],
      ['table', [
        ['Milestone', 'Owner', 'Acceptance criteria', 'Review date'],
        ['Accessible onboarding', 'Maya Chen', 'Every step works with VoiceOver and the keyboard', '9 October'],
        ['Resume export', 'Sam Okafor', 'All templates match the preview on A4 and Letter', '12 October'],
        ['Launch communications', 'Rohit Goyal', 'Welcome emails and help articles reviewed', '15 October'],
      ]],
      ['h2', 'Who ResumeGuru is for'],
      ['p', 'Students writing their first resume, who have more to say than they think and no idea how to say it.'],
      ['ul', ['Guided sections that ask the right questions', 'Templates that pass applicant tracking systems', 'A PDF that looks exactly like the preview']],
      ['agent', 'opus', 'Added the export acceptance criteria from RG-30 and RG-38.'],
      ['h2', 'Not yet'],
      ['p', 'Cover letters, job boards and anything that needs a recruiter account.'],
      ['h2', 'How we measure it'],
      ['p', 'A student finishes a first draft in one sitting, and the PDF they download is the one they saw. We track both from the first week.'],
    ],
    backlinks: ['RG-31 Onboarding checklist', 'Launch plan', '#resumeguru-launch'],
  };

  const channels = [
    { name: 'general', unread: 0 },
    { name: 'design-and-accessibility-review', unread: 3 },
    { name: 'resumeguru', unread: 0, project: 'ResumeGuru' },
    { name: 'resumeguru-launch', unread: 1, project: 'ResumeGuru' },
  ];
  /* #general, oldest first. kind: note | result | question | status */
  const chat = [
    { by: 'rohit', at: 'Mon 10:02', day: 'Monday', body: 'Welcome to KRNL. This is where the whole team talks. Project rooms are in the sidebar.' },
    { by: 'scout', at: '06:00', day: 'Today', kind: 'status', body: 'Morning triage: 4 new issues labelled, 2 assigned to Sam, 1 marked urgent (RG-41).' },
    { by: 'sam', at: '10:12', body: 'Shipped the export fix. PDF margins now match the preview on every template.' },
    { by: 'maya', at: '13:20', kind: 'question', body: 'The new onboarding copy is in the ResumeGuru brief. Can someone check the tone before Friday?' },
    { by: 'rohit', at: '14:40', body: '@claude-opus pick up RG-38 and open a PR when it is ready', replies: 2, run: 'r1' },
    { by: 'maya', at: '14:55', body: 'The mobile review is ready. Please check the onboarding journey, including the confirmation emails and the resume export. We need comfortable line lengths and clear actions on smaller screens.', code: 'const review = await exportResume({ format: "A4", includeCoverLetter: false });\nconsole.log(review.pages);', replies: 18 },
    { by: 'opus', at: '15:09', body: '**Concurrency cap.** Heavy jobs now take a slot before they start. At most 4 threads, and normally no more than 3 database proofs at once. Rollback: set `HEAVY_SLOTS=0`.' },
    { by: 'opus', at: '15:12', body: '**Request for a short quiet window** in the next 20 minutes, 15 minutes at most. One timing-sensitive test missed its 5 s deadline by 0.2 s at load 40.' },
    { by: 'opus', at: '15:15', kind: 'result', issue: 'RG-38', body: 'Opened **#128** for RG-38. Tests pass locally; the preview is up for review.' },
  ];

  /* Inbox: each item actionable. */
  const inbox = [
    { kind: 'ask', actor: 'mac', title: 'claude-code@macbook needs an answer on RG-32', preview: 'The preview needs a sample resume. Use the graduate template data, or add a new fixture?', where: 'Run on MacBook Air', at: '1m', unread: true, actions: ['Graduate data', 'New fixture', 'Reply'] },
    { kind: 'review', actor: 'opus', title: 'RG-33 is ready for your review', preview: 'Opened PR #131. Editor follows the app theme; 12 colours moved to tokens.', where: 'ResumeGuru', at: '2h', unread: true, actions: ['Accept', 'Send back'] },
    { kind: 'run', actor: 'opus', title: 'claude-opus@rog finished RG-38', preview: 'Opened #128. Tests pass locally; the preview is up for review.', where: 'ResumeGuru', at: '5m', unread: true },
    { kind: 'reply', actor: 'maya', title: 'Maya replied in a thread in #general', preview: 'Fixed the typos. Ready for your sign-off.', where: '#general', at: '12m', unread: true, more: 2 },
    { kind: 'question', actor: 'maya', title: 'Maya asked in #general', preview: 'The new onboarding copy is in the ResumeGuru brief. Can someone check the tone before Friday?', where: '#general', at: '2h', unread: true },
    { kind: 'mention', actor: 'maya', title: 'Maya mentioned you in #design-and-accessibility-review', preview: 'Please review the updated onboarding copy and the accessibility checklist before we share this with the team.', where: '#design-and-accessibility-review', at: '3h', unread: true, more: 19 },
    { kind: 'failed', actor: 'opus', title: 'A run failed: Update the launch plan', preview: 'Exit 1: the launch plan was being edited by Maya. Not changed.', where: 'ROG workstation', at: '1d' },
    { kind: 'assigned', actor: 'scout', title: 'Scout assigned you RG-38', preview: 'Stripe webhook retries', where: 'ResumeGuru', at: '9h' },
    { kind: 'mention', actor: 'sam', title: 'Sam mentioned you in #resumeguru', preview: '@Rohit can you approve the new export margins?', where: '#resumeguru', at: '1d' },
    { kind: 'comment', actor: 'maya', title: 'Maya commented on RG-35', preview: 'Moved this to next week so we can finish the checklist first.', where: 'ResumeGuru', at: '2d' },
  ];

  const projects = [
    { key: 'ROG', name: 'ROG Coordination' },
    { key: 'RG', name: 'ResumeGuru', current: true },
    { key: 'KOS', name: 'KRNL OS Build' },
  ];

  /* What the Rust daemon on each machine reports: one row per agent process it supervises. */
  const processes = [
    { machine: 'mac', pid: 48211, agent: 'mac', cli: 'claude', run: 'r3', cwd: '~/code/resumeguru', up: '4m', cpu: '3%', mem: '412 MB', state: 'waiting' },
    { machine: 'rog', pid: 902114, agent: 'opus', cli: 'claude', run: 'r1', cwd: '~/Coding/resumeguru', up: '12m', cpu: '41%', mem: '1.1 GB', state: 'running' },
    { machine: 'rog', pid: 902530, agent: 'codex', cli: 'codex', run: 'r2', cwd: '~/Coding/resumeguru', up: '31m', cpu: '88%', mem: '2.4 GB', state: 'running' },
    { machine: 'rog', pid: 1033, agent: 'scout', cli: 'claude', run: null, cwd: '~', up: '17d', cpu: '0%', mem: '96 MB', state: 'idle' },
    { machine: 'build', pid: 77120, agent: 'terra', cli: 'claude', run: 'r4', cwd: '/srv/krnl-os', up: '47m', cpu: '62%', mem: '3.0 GB', state: 'running' },
  ];

  /* One run opened full size: its scrollback, and someone typing into it. */
  const terminal = {
    run: 'r1',
    scrollback: [
      ['dim', '$ claude --session rg-38 "Pick up RG-38 and open a PR when it is ready"'],
      ['say', 'Reading the issue and the billing module first.'],
      ['tool', 'Read', 'convex/billing/webhooks.ts'],
      ['tool', 'Grep', '"deliveryId" in convex/billing', '6 matches'],
      ['say', 'The retry handler keys on the delivery id, but Stripe resends with a new one. I will key on the event id.'],
      ['tool', 'Edit', 'convex/billing/webhooks.ts', '+14 −3'],
      ['diff', '-  const seen = await byDelivery(ctx, delivery.id);'],
      ['diff', '+  const seen = await byEvent(ctx, event.id);'],
      ['diff', '+  if (seen?.appliedAt) return { skipped: true };'],
      ['tool', 'Edit', 'convex/billing/webhooks.test.ts', '+41'],
      ['tool', 'Bash', 'npx vitest run convex/billing'],
      ['out', ' ✓ convex/billing/webhooks.test.ts (9 tests) 412ms'],
      ['out', ' ✓ retries a failed delivery once'],
      ['out', ' ✓ ignores a delivery it has already applied'],
      ['out', ' ✓ keeps the order of two events for one invoice'],
      ['out', ' Test Files  3 passed (3)'],
      ['out', '      Tests  27 passed (27)'],
      ['tool', 'Bash', 'npm run lint'],
      ['user', 'rohit', 'Also check that a refund event never retries.'],
      ['say', 'Good point. Refunds go through the same handler; adding a case.'],
      ['tool', 'Edit', 'convex/billing/webhooks.test.ts', '+12'],
      ['live', 'Running the regression tests for duplicate deliveries'],
    ],
    typing: 'Open the PR as a draft and ask Maya to review',
    steering: 'rohit',
    watchers: ['rohit', 'maya'],
    files: [['convex/billing/webhooks.ts', '+14 −3'], ['convex/billing/webhooks.test.ts', '+53']],
  };

  /* Local-first: this device keeps working offline and syncs when it can. state: online | syncing | offline */
  const sync = {
    state: 'offline',
    since: '14m',
    lastSynced: '14m ago',
    device: 'MacBook Air',
    pending: [
      { kind: 'issue', what: 'RG-31 moved to In progress', at: '9m' },
      { kind: 'doc', what: 'ResumeGuru product brief: 2 edits', at: '6m' },
      { kind: 'message', what: 'Message in #general', at: '2m' },
    ],
    unsent: 'Looked at the onboarding copy on the train. Tone is right; two sentences are too long. Edits are in the brief.',
    reachable: ['mac'], // machines this device can still reach; the others are unknown until online
  };

  /* Encrypted on the device. */
  const security = {
    lockedAfter: '15 minutes idle',
    unlockWith: 'Touch ID',
    recoveryKey: ['K7QF', '2M9X', 'TR4D', 'P8WN', 'Z3HC', 'V6JB', 'L1YE', 'Q5SG'],
    pairing: { device: 'ROG workstation', platform: 'Ubuntu 26.04', via: 'Tailscale, 100.84.12.7', code: '482 913', requested: 'just now' },
    devices: [
      { name: 'MacBook Air', platform: 'macOS', added: '2 Sep', current: true },
      { name: 'iPhone 16', platform: 'iOS', added: '2 Sep' },
    ],
  };

  return { workspace: 'KRNL', me: people.rohit, people, machines, runs, queued, recent, review, issues, statuses, priorities, doc, channels, chat, inbox, projects, processes, terminal, sync, security };
})();

/* Shared helpers every direction may use. */
window.KRNLkit = {
  esc: (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]),
  /* **bold** and `code` only, after escaping. */
  md(s) {
    return this.esc(s)
      .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/(^|\s)(@[\w-]+)/g, '$1<span class="mention">$2</span>');
  },
  /* ?screen=issues&theme=dark, or #issues-dark (hash links survive hosts that drop query strings). */
  /* Two pseudo-screens: web is Issues in a browser tab (frame 'web'), regions is mission control with
     the desktop window's drag regions and traffic-light area drawn over it. */
  params() {
    const q = new URLSearchParams(location.search);
    /* #mission-dark, or #rail-mission-dark for D with an icon strip (nav 'rail'). */
    const m = /^#(?:(rail)-)?(\w+)-(light|dark)$/.exec(location.hash) || [];
    const h = [m[0], m[2], m[3]];
    const nav = m[1] || q.get('nav') || 'sidebar';
    let screen = h[1] || q.get('screen') || 'mission';
    let frame = q.get('frame') || 'app';
    let regions = q.has('regions');
    if (screen === 'web') { screen = 'issues'; frame = 'web'; }
    if (screen === 'regions') { screen = 'mission'; regions = true; }
    return { screen, frame, regions, nav, theme: h[2] || q.get('theme') || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') };
  },
};

/* Drag regions: each direction marks its title bar's empty space data-drag (Tauri's data-tauri-drag-region)
   and the traffic-light reservation data-lights. With regions on, both are drawn. */
addEventListener('DOMContentLoaded', () => {
  if (!KRNLkit.params().regions) return;
  const css = document.createElement('style');
  css.textContent = `[data-drag]{background-image:repeating-linear-gradient(135deg,rgba(234,71,17,.22) 0 5px,transparent 5px 11px)!important;outline:1px dashed rgba(234,71,17,.8);outline-offset:-1px}
[data-lights]{outline:2px solid #2f7de1;outline-offset:2px;border-radius:4px}
.krnl-legend{position:fixed;z-index:99;right:16px;bottom:16px;display:flex;flex-direction:column;gap:6px;padding:10px 12px;background:#1f1f1e;color:#e7e7e6;border-radius:8px;font:500 12px/1.3 system-ui,sans-serif}
.krnl-legend i{display:inline-block;width:22px;height:12px;vertical-align:-2px;margin-right:8px}`;
  document.head.appendChild(css);
  const legend = document.createElement('div');
  legend.className = 'krnl-legend';
  legend.innerHTML = '<span><i style="background:repeating-linear-gradient(135deg,rgba(234,71,17,.7) 0 3px,transparent 3px 6px);outline:1px dashed #ea4711"></i>Drags the window</span><span><i style="outline:2px solid #2f7de1"></i>macOS traffic lights</span><span style="opacity:.7">Controls inside the bar stay clickable</span>';
  document.body.appendChild(legend);
});

/* A small switcher for people browsing the prototypes. Hidden from the screenshot script (webdriver). */
addEventListener('hashchange', () => location.reload());
addEventListener('DOMContentLoaded', () => {
  if (navigator.webdriver) return;
  const { screen, theme } = KRNLkit.params();
  const link = (s, t, label, on) => `<a href="#${s}-${t}" style="padding:6px 9px;border-radius:6px;text-decoration:none;color:${on ? '#141413' : '#e7e7e6'};background:${on ? '#e7e7e6' : 'transparent'}">${label}</a>`;
  const bar = document.createElement('nav');
  bar.setAttribute('aria-label', 'Prototype screens');
  bar.style.cssText = 'position:fixed;z-index:99;left:50%;transform:translateX(-50%);bottom:calc(12px + env(safe-area-inset-bottom,0px));display:flex;flex-wrap:wrap;justify-content:center;gap:2px;padding:4px;max-width:calc(100vw - 24px);background:#1f1f1e;border:1px solid rgba(231,231,230,.18);border-radius:10px;font:500 12px/1 system-ui,sans-serif;opacity:.94';
  bar.innerHTML = [['mission', 'Mission'], ['issues', 'Issues'], ['doc', 'Doc'], ['chat', 'Chat'], ['inbox', 'Inbox']].map(([s, l]) => link(s, theme, l, s === screen)).join('') +
    '<span style="width:1px;background:rgba(231,231,230,.2);margin:2px 4px"></span>' + link(screen, theme === 'dark' ? 'light' : 'dark', theme === 'dark' ? 'Light' : 'Dark', false);
  document.body.appendChild(bar);
});
