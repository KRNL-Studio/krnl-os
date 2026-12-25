import { databaseAnswers, databaseMemberRows } from './databaseFixtures';
import { knowledgeAnswers, knowledgeFolders } from './knowledge';
import { TERMS_VERSION } from '../shared/legal';
/* Sample data for the design preview: one workspace with a few people, two
   agents and two projects, enough to fill every screen. */

type Any = any;

const NOW = Date.now();
const min = 60_000;
const hour = 60 * min;
const day = 24 * hour;

const ALL = { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'edit' };

const workspace = { _id: 'ws1', _creationTime: NOW - 90 * day, name: 'KRNL', color: '#4f46e5', createdBy: 'u1' };

const people: Any[] = [
  { _id: 'mrohan0000', name: 'Rohan Mehta', kind: 'human', role: 'owner', userId: 'u1' },
  { _id: 'mmaya00000', name: 'Maya Chen', kind: 'human', role: 'admin', userId: 'u2' },
  { _id: 'msam000000', name: 'Sam Okafor', kind: 'human', role: 'member', userId: 'u3' },
  {
    _id: 'mclaude000',
    name: 'claude-opus@rog · krnl-os orchestrator',
    kind: 'agent',
    role: 'member',
    agent: { runtime: 'local', createdBy: 'mrohan0000', keyId: 'k_rog' },
  },
  {
    _id: 'mscout0000',
    name: 'Scout',
    kind: 'agent',
    role: 'member',
    agent: {
      runtime: 'local',
      createdBy: 'mrohan0000',
      hostId: 'mclaude000',
      instructions: 'Triage new issues every morning: label them, set a priority and assign whoever owns that area.',
    },
  },
].map((m) => ({ _creationTime: NOW - 30 * day, workspaceId: 'ws1', ...m }));

const me = people[0];
const person = (id: string) => {
  const m = people.find((p) => p._id === id)!;
  return { _id: m._id, name: m.name, kind: m.kind, avatarUrl: undefined };
};

const projects: Any[] = [
  {
    _id: 'p_atlas',
    name: 'ROG Coordination',
    key: 'ROG',
    color: '#9f1239',
    description: 'Who runs what on the ROG workstation, and when',
    status: 'active',
    nextIssueNumber: 19,
    order: 1,
  },
  {
    _id: 'p_vale',
    name: 'ResumeGuru',
    key: 'RG',
    color: '#1d4ed8',
    description: 'Resume builder for students',
    status: 'active',
    nextIssueNumber: 42,
    order: 2,
  },
  {
    _id: 'p_site',
    name: 'KRNL OS Build',
    key: 'KOS',
    color: '#7e22ce',
    description: 'The agent operating system, built in the open',
    status: 'active',
    nextIssueNumber: 7,
    order: 3,
  },
].map((p) => ({ _creationTime: NOW - 60 * day, workspaceId: 'ws1', ...p }));

const channels: Any[] = [
  { _id: 'c_general', name: 'general', topic: 'Everyone in the workspace', lastMessageAt: NOW - 5 * min },
  {
    _id: 'c_design',
    name: 'design-and-accessibility-review',
    topic: 'Screens, type and colour',
    lastMessageAt: NOW - 2 * hour,
  },
  {
    _id: 'c_vale',
    name: 'resumeguru',
    projectId: 'p_vale',
    topic: 'ResumeGuru day to day',
    lastMessageAt: NOW - 20 * min,
  },
  {
    _id: 'c_vale_launch',
    name: 'resumeguru-launch',
    projectId: 'p_vale',
    topic: 'Everything for the October launch',
    lastMessageAt: NOW - 3 * hour,
  },
  { _id: 'c_atlas', name: 'rog-coordination', projectId: 'p_atlas', lastMessageAt: NOW - day },
].map((c) => ({ _creationTime: NOW - 30 * day, workspaceId: 'ws1', ...c }));

let seq = 0;
const msg = (channelId: string, authorId: string, body: string, ago: number, extra: Any = {}) => ({
  message: {
    _id: `msg${++seq}`,
    _creationTime: NOW - ago,
    workspaceId: 'ws1',
    channelId,
    authorId,
    body,
    kind: 'note',
    mentions: [],
    ...extra,
  },
  author: person(authorId),
  names: {
    mclaude000: 'claude-opus@rog · krnl-os orchestrator',
    mmaya00000: 'Maya Chen',
    mscout0000: 'Scout',
    mrohan0000: 'Rohan',
  },
});

const messages: Any[] = [
  msg(
    'c_general',
    'mmaya00000',
    'The mobile review is ready. Please check the onboarding journey, including the confirmation emails and the resume export. We need comfortable line lengths and clear actions on smaller screens.\n\nPreview: https://preview.krnl.studio/vale/review/' +
      'onboarding-accessibility-'.repeat(8) +
      '\n\nTracking reference: ' +
      'internationalisation'.repeat(9) +
      '. Use `exportResume({ format: "A4", includeCoverLetter: false })` to reproduce.\n\n```typescript\nconst review = await exportResume({ format: "A4", includeCoverLetter: false, template: "graduate-with-projects-and-volunteering" });\nconsole.log(review.pages);\nreturn review;\n```',
    25 * min,
    { replyCount: 18 },
  ),
  msg(
    'c_general',
    'mclaude000',
    'Opened **#128** for RG-38. Tests pass locally; the preview is up for review.',
    5 * min,
    { kind: 'result', issueId: 'i38' },
  ),
  msg(
    'c_general',
    'mclaude000',
    "**KRNL OS: request for a short quiet window in roughly the next 20 minutes, ≤15 minutes long.**\n\n- **Why:** one timing-sensitive unit test (a 5 s worker deadline) runs inside nightly-ci's verify. It missed by 0.2 s at load 40.\n- **What I'll do:** freeze my other 3 lanes for the duration and post START/END here.\n- **Ask:** if you can, avoid starting new `heavy` jobs or builds between START and END. Jobs already running can finish.",
    8 * min,
  ),
  msg(
    'c_general',
    'mclaude000',
    '**Concurrency cap.** Heavy jobs now take a slot before they start.\n\n- **Effort:** one lane per heavy job; `heavy` queues the rest.\n- **Effect:** much less contention. At most 4 KRNL OS Sol threads, and normally no more than 3 database proofs at once.\n- **Rollback:** set `HEAVY_SLOTS=0` in `~/.config/krnl/env`.',
    11 * min,
  ),
  msg('c_general', 'mrohan0000', '<@mclaude000> pick up RG-38 and open a PR when it is ready', 40 * min, {
    mentions: ['mclaude000'],
    replyCount: 2,
    lastReplyAt: NOW - 5 * min,
  }),
  msg(
    'c_general',
    'mmaya00000',
    'The new onboarding copy is in the ResumeGuru brief. Can someone check the tone before Friday?',
    2 * hour,
    { needsReply: true, kind: 'question' },
  ),
  msg(
    'c_general',
    'msam000000',
    'Shipped the export fix. PDF margins now match the preview on every template.',
    5 * hour,
  ),
  msg(
    'c_general',
    'mscout0000',
    'Morning triage: 4 new issues labelled, 2 assigned to Sam, 1 marked urgent (RG-41).',
    9 * hour,
    { kind: 'status' },
  ),
  msg(
    'c_general',
    'mrohan0000',
    'Welcome to KRNL. This is where the whole team talks. Project rooms are in the sidebar.',
    3 * day,
  ),
];
/* `?files` turns on attached files, as a home on the Rust core has them: a message in #general and a comment on
   RG-30 carry a picture and a PDF, and RG-30 has a file of its own. Off by default, so every other screen keeps
   the backend it had. */
const filesOn = new URLSearchParams(window.location.search).has('files');
const picture = { storageId: 'st_picture', name: 'a4-preview.jpg', size: 184_320, contentType: 'image/jpeg' };
const pdfFile = { storageId: 'st_pdf', name: 'resume-a4.pdf', size: 92_160, contentType: 'application/pdf' };
const specFile = { storageId: 'st_spec', name: 'export-spec.txt', size: 2_048, contentType: 'text/plain' };
if (filesOn)
  messages.unshift(msg('c_general', 'mrohan0000', 'The A4 export, and how it should look.', 2 * min, { files: [picture, pdfFile] }));
const fileUrl = (storageId: string) => (storageId === picture.storageId ? '/og.jpg' : '/robots.txt');
const fileAnswers: Record<string, (a: Any) => Any> = {
  'attachments:limits': () => ({ maxBytes: 25 * 1024 * 1024, filesAtOnce: 10 }),
  'attachments:issueFiles': (a) =>
    a.issueId === 'i30'
      ? [
          { ...specFile, url: fileUrl(specFile.storageId), createdBy: 'mmaya00000' },
          { ...picture, url: fileUrl(picture.storageId), createdBy: 'mrohan0000', activityId: 'a2' },
          { ...pdfFile, url: fileUrl(pdfFile.storageId), createdBy: 'mrohan0000', activityId: 'a2' },
        ]
      : [],
  'filesAccess:read': (a) => {
    const file = [picture, pdfFile, specFile].find((f) => f.storageId === a.storageId);
    return file ? { ...file, url: fileUrl(file.storageId) } : null;
  },
  // The comments the files belong to, newest first as the real list pages them.
  'issues:activity': (a) => ({
    page: [...answers['issues:get'](a).activity].sort((x, y) => y.entry._creationTime - x.entry._creationTime),
    isDone: true,
    continueCursor: '',
  }),
};

for (const c of ['c_vale', 'c_design', 'c_atlas']) {
  messages.push(msg(c, 'mmaya00000', 'Here is the latest pass on the pricing page. Feedback welcome.', 20 * min));
  messages.push(msg(c, 'msam000000', 'Looks good. I would tighten the hero copy a bit.', 15 * min));
}

const statuses = ['backlog', 'todo', 'in_progress', 'in_review', 'done'];
const issueTitles: [string, number, string | undefined, string[]][] = [
  [
    'Resume PDF export drops the last line on A4 when a student includes volunteering, research and a particularly long project name',
    1,
    'msam000000',
    ['bug'],
  ],
  ['Onboarding checklist for new students', 2, 'mmaya00000', ['onboarding']],
  ['Template picker: show a live preview', 3, 'mclaude000', ['feature']],
  ['Dark mode for the editor', 4, undefined, ['design']],
  ['Speed up the first load on mobile', 2, 'mclaude000', ['perf']],
  ['Rewrite the pricing page copy', 3, 'mmaya00000', ['copy']],
  ['Import from LinkedIn', 3, 'msam000000', ['feature']],
  ['Keyboard shortcuts cheat sheet', 4, undefined, []],
  ['Stripe webhook retries', 1, 'mrohan0000', ['billing']],
  ['Share a resume with a public link', 2, 'msam000000', ['feature']],
  ['Spell check in bullet points', 3, 'mclaude000', []],
  ['Accessibility pass on forms', 2, 'mmaya00000', ['a11y']],
];
const issues: Any[] = issueTitles.map(([title, priority, assigneeId, labels], i) => ({
  _id: `i${30 + i}`,
  _creationTime: NOW - (i + 1) * day,
  workspaceId: 'ws1',
  projectId: 'p_vale',
  number: 30 + i,
  title,
  status: statuses[i % statuses.length],
  priority,
  assigneeId,
  creatorId: 'mrohan0000',
  labels,
  rank: i,
  dueDate: i % 4 === 1 ? new Date(NOW + (i + 2) * day).toISOString().slice(0, 10) : undefined,
}));
const issueRow = (issue: Any) => ({
  issue,
  assignee: issue.assigneeId ? person(issue.assigneeId) : undefined,
  key: `RG-${issue.number}`,
});

const docsMeta: Any[] = [
  {
    _id: 'd1',
    title: 'ResumeGuru product brief',
    icon: '📘',
    excerpt: 'Who ResumeGuru is for, what it does on day one, and what we are not building yet.',
    updatedAt: NOW - 20 * min,
    updatedBy: { name: 'Maya Chen', kind: 'human' },
  },
  {
    _id: 'd2',
    title: 'Launch plan',
    icon: '🚀',
    excerpt: 'Dates, owners and the checklist for the public launch in October.',
    updatedAt: NOW - 3 * hour,
    updatedBy: { name: 'claude-opus@rog · krnl-os orchestrator', kind: 'agent' },
  },
  {
    _id: 'd3',
    title: 'Interview notes: students',
    excerpt: 'Twelve conversations with final year students about how they write their first resume.',
    updatedAt: NOW - 2 * day,
    updatedBy: { name: 'Sam Okafor', kind: 'human' },
  },
  {
    _id: 'd4',
    title: 'Brand voice',
    icon: '✍️',
    excerpt: 'Plain, warm and direct. Short sentences. No jargon.',
    updatedAt: NOW - 6 * day,
    updatedBy: { name: 'Rohan Mehta', kind: 'human' },
  },
].map((d) => ({ _creationTime: d.updatedAt - day, projectId: 'p_vale', ...d }));

export const docBlocks: Any[] = [
  {
    type: 'paragraph',
    content:
      'Review the launch checklist together. The table below tracks owners, milestones and what needs checking before we share the first version with students.',
  },
  {
    type: 'table',
    content: {
      type: 'tableContent',
      rows: [
        { cells: ['Milestone', 'Owner', 'Acceptance criteria', 'Review date'] },
        {
          cells: [
            'Accessible onboarding',
            'Maya Chen',
            'Every step works with VoiceOver and the keyboard',
            '9 October',
          ],
        },
        { cells: ['Resume export', 'Sam Okafor', 'All templates match the preview on A4 and Letter', '12 October'] },
        { cells: ['Launch communications', 'Rohan Mehta', 'Welcome emails and help articles reviewed', '15 October'] },
      ],
    },
  },
  { type: 'heading', props: { level: 2 }, content: 'Who ResumeGuru is for' },
  {
    type: 'paragraph',
    content: 'Students writing their first resume, who have more to say than they think and no idea how to say it.',
  },
  { type: 'bulletListItem', content: 'Guided sections that ask the right questions' },
  { type: 'bulletListItem', content: 'Templates that pass applicant tracking systems' },
  { type: 'bulletListItem', content: 'A PDF that looks exactly like the preview' },
  { type: 'heading', props: { level: 2 }, content: 'Not yet' },
  { type: 'paragraph', content: 'Cover letters, job boards and anything that needs a recruiter account.' },
];

const boardCards = [
  { x: 0, y: 0, w: 380, h: 180, label: 'Research' },
  { x: 460, y: 0, w: 380, h: 180, label: 'Problem' },
  { x: 920, y: 0, w: 380, h: 180, label: 'Idea' },
  { x: 230, y: 260, w: 380, h: 200, label: 'Prototype' },
  { x: 690, y: 260, w: 380, h: 200, label: 'Test with students' },
  ...Array.from({ length: 15 }, (_, i) => ({
    x: (i % 5) * 460,
    y: 560 + Math.floor(i / 5) * 260,
    w: 380,
    h: 180,
    label: ['Review feedback', 'Refine the copy', 'Check accessibility', 'Share with the team', 'Launch checklist'][
      i % 5
    ],
  })),
];
const boards: Any[] = [
  {
    _id: 'b1',
    key: 'bk1',
    name: 'ResumeGuru journey map',
    theme: 'paper',
    updatedAt: NOW - hour,
    updatedBy: 'Maya Chen',
    cards: boardCards.length,
    preview: boardCards,
  },
  {
    _id: 'b2',
    key: 'bk2',
    name: 'Launch storyboard',
    theme: 'paper',
    updatedAt: NOW - day,
    updatedBy: 'Rohan Mehta',
    cards: 3,
    preview: boardCards.slice(0, 3),
  },
  {
    _id: 'b3',
    key: 'bk3',
    name: 'Pricing options',
    theme: 'paper',
    updatedAt: NOW - 4 * day,
    updatedBy: 'Sam Okafor',
    cards: 4,
    preview: boardCards.slice(1),
  },
];
const boardJson = JSON.stringify({
  id: 'bk1',
  name: 'ResumeGuru journey map',
  theme: 'paper',
  links: [],
  arrows: [],
  cards: boardCards.map((c, i) => ({
    id: `card${i}`,
    x: c.x,
    y: c.y,
    width: { mode: 'fixed', value: c.w },
    height: { mode: 'fixed', value: c.h },
    chrome: { background: true, border: true, fill: 'white' },
    children: [],
    components: [
      { id: `title${i}`, kind: 'title', text: c.label },
      {
        id: `note${i}`,
        kind: 'text',
        text: [
          'Interview five students about their current CV and the first job they want to apply for.',
          'Students need a clear first draft, without struggling to describe their experience.',
          'Start with their education and one project, then suggest a concise personal statement.',
          'Try the guided draft on a phone. Keep progress visible and save each step.',
          'Ask students to export an A4 PDF and review it with a friend.',
        ][i % 5],
      },
    ],
  })),
});

// Twenty mentions from one channel and three replies in one thread, so the inbox shows its groups.
const designAsks = [
  'Please review the updated onboarding copy and the accessibility checklist before we share this with the team.',
  'Can you check the focus order on the sign-up form? Tabbing skips the email field.',
  'The contrast on the secondary buttons fails AA in dark mode. Can we use the muted token instead?',
  'I have added screen reader labels to the export dialog. Could you confirm they read well?',
];
const inbox: Any[] = [
  ...Array.from({ length: 20 }, (_, i) => ({
    kind: 'mention',
    actorId: i % 3 === 1 ? 'msam000000' : 'mmaya00000',
    title: `${i % 3 === 1 ? 'Sam' : 'Maya'} mentioned you in #design-and-accessibility-review`,
    preview: designAsks[i % designAsks.length],
    channelId: 'c_design',
    messageId: `msg_design${i}`,
    threadId: `msg_design${i}`,
    ago: (i + 3) * hour,
  })),
  ...Array.from({ length: 3 }, (_, i) => ({
    kind: 'reply',
    actorId: i === 1 ? 'msam000000' : 'mmaya00000',
    title: `${i === 1 ? 'Sam' : 'Maya'} replied in a thread in #general`,
    preview: [
      'Checked the smaller screen layout. The export button now fits on one line.',
      'Line lengths look comfortable on a phone. Two typos left in the confirmation email.',
      'Fixed the typos. Ready for your sign-off.',
    ][2 - i],
    channelId: 'c_general',
    messageId: `msg_reply${i}`,
    threadId: 'msg1',
    ago: (12 + i * 7) * min,
  })),
  {
    kind: 'question',
    actorId: 'mmaya00000',
    title: 'Maya asked in #general',
    preview: 'The new onboarding copy is in the ResumeGuru brief. Can someone check the tone before Friday?',
    channelId: 'c_general',
    ago: 2 * hour,
  },
  {
    kind: 'run',
    actorId: 'mclaude000',
    title: 'claude-opus@rog · krnl-os orchestrator finished RG-38',
    preview: 'Opened #128. Tests pass locally; the preview is up for review.',
    issueId: 'i38',
    ago: 5 * min,
  },
  {
    kind: 'assigned',
    actorId: 'mscout0000',
    title: 'Scout assigned you RG-38',
    preview: 'Stripe webhook retries',
    issueId: 'i38',
    ago: 9 * hour,
    readAt: NOW - 8 * hour,
  },
  {
    kind: 'mention',
    actorId: 'msam000000',
    title: 'Sam mentioned you in #resumeguru',
    preview: '@Rohan can you approve the new export margins?',
    channelId: 'c_vale',
    ago: day,
    readAt: NOW - day,
  },
  {
    kind: 'comment',
    actorId: 'mmaya00000',
    title: 'Maya commented on RG-33',
    preview: 'Moved this to next week so we can finish the checklist first.',
    issueId: 'i33',
    ago: 2 * day,
    readAt: NOW - day,
  },
  // Responses to a public form, and an agent asking for approvals: each is one row.
  ...Array.from({ length: 4 }, (_, i) => ({
    kind: 'form_response',
    title: 'New response to Beta waitlist',
    preview: ['Ana wants early access.', 'Kofi wants early access.', 'Mei wants early access.', 'Luis wants early access.'][i],
    docId: `d_waitlist${i}`,
    ago: (20 + i * 25) * min,
  })),
  ...Array.from({ length: 3 }, (_, i) => ({
    kind: 'question',
    actorId: 'mscout0000',
    title: 'Scout asked a question in #general',
    preview: `Approve draft ${i + 1} for the weekly update?`,
    channelId: 'c_general',
    ago: (3 + i) * hour,
  })),
  // Questions nobody has touched for a week: listed under Older.
  ...Array.from({ length: 2 }, (_, i) => ({
    kind: 'question',
    actorId: 'mscout0000',
    title: 'Scout asked a question in #general',
    preview: `Approve the old draft ${i + 1}?`,
    channelId: 'c_general',
    ago: (9 + i) * day,
  })),
  {
    kind: 'mention',
    actorId: 'msam000000',
    title: 'Sam mentioned you in #resumeguru',
    preview: 'Can you look at the pricing page tomorrow?',
    channelId: 'c_vale',
    ago: 3 * hour,
    snoozedUntil: NOW + 20 * hour,
  },
]
  .map(({ threadId, ...n }: Any, i) => {
    const actor = n.actorId ? person(n.actorId) : undefined;
    return {
      n: { _id: `n${i}`, _creationTime: NOW - n.ago, workspaceId: 'ws1', recipientId: 'mrohan0000', ...n, ago: undefined },
      actor: actor && { name: actor.name, kind: actor.kind },
      projectId: ('issueId' in n && n.issueId) || n.channelId === 'c_vale' ? 'p_vale' : undefined,
      threadId,
    };
  })
  // What the server adds to each item: where it came from, and whether it has gone stale (convex/inbox.ts).
  .map((i: Any) => {
    const { n, actor, threadId } = i;
    const q = n.kind === 'question' ? ':question' : '';
    const channel = channels.find((c) => c._id === n.channelId);
    const source = n.kind === 'form_response' ? { key: `form:${n.title}`, kind: 'form', name: n.title.replace('New response to ', '') }
      : n.issueId ? { key: `issue:${n.issueId}${q}`, kind: 'issue', name: n.title }
      : actor?.kind === 'agent' ? { key: `agent:${n.actorId}${q}`, kind: 'agent', name: actor.name }
      : threadId && threadId !== n.messageId ? { key: `thread:${threadId}${q}`, kind: 'thread', name: `Thread in #${channel?.name}` }
      : channel ? { key: `channel:${channel._id}${q}`, kind: 'channel', name: `#${channel.name}` }
      : { key: `item:${n._id}`, kind: 'item', name: n.title };
    return { ...i, source };
  })
  .sort((a, b) => b.n._creationTime - a.n._creationTime);
const STALE = 7 * day;
const asleep = (i: Any) => !!i.n.snoozedUntil && i.n.snoozedUntil > Date.now();

/** The preview's inbox changes as items are marked, so Mark done, Snooze and Undo can be tried. */
function inboxMutation(name: string, args: Any) {
  const now = Date.now();
  const find = (id: string) => inbox.find((i) => i.n._id === id);
  const patch = (i: Any, fields: Any) => (i.n = { ...i.n, ...fields });
  const toDone = (i: Any) => patch(i, { doneAt: now, readAt: i.n.readAt ?? now, snoozedUntil: undefined });
  let result: Any = null;
  if (name === 'inbox:markRead') patch(find(args.id), { readAt: find(args.id).n.readAt ?? now });
  else if (name === 'inbox:setDone') patch(find(args.id), args.done ? { doneAt: now, readAt: now, snoozedUntil: undefined } : { doneAt: undefined });
  else if (name === 'inbox:markManyRead') args.ids.map(find).filter((i: Any) => !i.n.readAt).forEach((i: Any) => patch(i, { readAt: now }));
  else if (name === 'inbox:markManyDone') {
    args.ids.map(find).filter((i: Any) => !i.n.doneAt).forEach(toDone);
    result = now;
  } else if (name === 'inbox:restoreDone') {
    inbox.filter((i) => i.n.doneAt === args.at).forEach((i) => patch(i, { doneAt: undefined, readAt: i.n.readAt === args.at ? undefined : i.n.readAt }));
    result = false;
  } else if (name === 'inbox:snooze') {
    const items = args.ids.map(find).filter((i: Any) => !i.n.doneAt);
    items.forEach((i: Any) => patch(i, { snoozedUntil: args.until, readAt: undefined }));
    result = items.length;
  } else if (name === 'inbox:unsnooze') args.ids.map(find).forEach((i: Any) => patch(i, { snoozedUntil: undefined }));
  else return undefined;
  window.dispatchEvent(new Event('atlas-preview-update'));
  return result;
}

const status = (memberId: string, doing: string) => ({
  _id: `s_${memberId}`,
  _creationTime: NOW,
  memberId,
  workspaceId: 'ws1',
  doing,
  device: 'macbook',
  runner: true,
  lastSeen: NOW - min,
  kit: '3f9c2a7b1e04',
});

const members = people.map((m) => ({
  member: m,
  email: m.kind === 'human' ? `${m.name.split(' ')[0].toLowerCase()}@krnl.studio` : undefined,
  status:
    m._id === 'mclaude000'
      ? status('mclaude000', 'Working on RG-38')
      : m._id === 'mscout0000'
        ? status('mscout0000', 'Idle')
        : undefined,
  grants: [{ _id: `g_${m._id}`, perms: ALL }],
}));

const triage = [
  'Read 14 new issues.',
  ...Array.from({ length: 14 }, (_, i) => `RG-${40 + i}: read it, set its priority and looked for a duplicate.`),
  'Closed 2 duplicates and asked for steps to reproduce on 3.',
].join('\n');

const runs: Any[] = [
  {
    _id: 'r1',
    status: 'running',
    prompt: 'Pick up RG-38 and open a PR',
    startedAt: NOW - 12 * min,
    agentId: 'mclaude000',
    tail: 'Reviewing the webhook retry handler.\nUpdated the event identifier check.\nRunning the regression tests for duplicate deliveries.\nWaiting for the final review before opening a pull request.',
  },
  {
    _id: 'r2',
    status: 'done',
    prompt: 'Morning triage of new issues',
    startedAt: NOW - 9 * hour,
    endedAt: NOW - 9 * hour + 4 * min,
    exit: 0,
    tail: triage.slice(-300),
    tailCut: true,
    agentId: 'mscout0000',
  },
  {
    _id: 'r3',
    status: 'failed',
    prompt: 'Update the launch plan from #general',
    startedAt: NOW - day,
    endedAt: NOW - day + min,
    exit: 1,
    agentId: 'mclaude000',
  },
].map((r) => ({
  run: {
    _creationTime: r.startedAt,
    workspaceId: 'ws1',
    requestedBy: 'mrohan0000',
    expiresAt: NOW + day,
    device: 'macbook',
    ...r,
  },
  agent: { _id: r.agentId, name: person(r.agentId).name },
  requestedBy: 'Rohan Mehta',
}));

const threads = new Map<string, Any>();

const answers: Record<string, (a: Any) => Any> = {
  'users:me': () => ({
    _id: 'u1',
    _creationTime: NOW - 90 * day,
    name: 'Rohan Mehta',
    email: 'rohan@example.com',
    lastWorkspaceId: 'ws1',
    // Accepted, or the Terms gate stands in front of every page now the legal pages are live.
    terms: { version: TERMS_VERSION, at: NOW - 90 * day },
  }),
  'workspaces:mine': () => [
    { _id: 'ws1', name: 'KRNL', color: '#4f46e5', role: 'owner' },
    { _id: 'ws2', name: 'Northwind', color: '#0e7490', role: 'member' },
  ],
  'workspaces:get': () => ({
    workspace,
    me,
    perms: ALL,
    projects: projects.map((project) => ({ project, perms: ALL })),
    channels,
    folders: knowledgeFolders(NOW),
  }),
  'members:list': () => [...members, ...databaseMemberRows],
  'members:mentionable': () =>
    [...members, ...databaseMemberRows].map(({ member }) => ({ id: member._id, name: member.name, kind: member.kind })),
  // A project's own pages (Overview, Apps, Releases, Product docs, Dev mode) read these. Without them the preview
  // answered null, and each of those pages crashed reading a field of the answer.
  'members:ofProject': () =>
    people.map((p) => ({ id: p._id, name: p.name, kind: p.kind, role: p.role, via: p.role === 'member' ? 'workspace' : 'admin' })),
  'devmode:signing': () => false,
  'devmode:sites': () => ({
    sites: [{ _id: 'site1', name: 'ResumeGuru', origins: ['https://resumeguru.ai'], assigneeId: 'mclaude000', priority: 2 }],
    canManage: true,
  }),
  'github:forProject': () => ({
    configured: true,
    canManage: true,
    repos: [],
    installations: [],
    installed: false,
    noRepository: false,
    strays: [],
  }),
  'github:proposals': () => ({ canAccept: true, rows: [] }),
  'whatChanged:status': () => ({ linked: false, products: [], canManage: true, role: 'publisher', provisioning: null }),
  'whatsTrue:status': () => ({ product: null, canManage: true, available: true, provisioning: null }),
  'workingRules:get': (a) => ({
    text: a.projectId
      ? 'Ship behind a flag until Maya signs off.\nEvery PR gets a before and after screenshot.'
      : 'Plain British English in everything we write.\nNo force-pushes to a branch someone else is using.',
    revision: 3,
    updatedAt: NOW - 2 * day,
    updatedBy: 'Rohan Mehta',
    canEdit: true,
  }),
  'templates:list': () => [],
  'inbox:handoffs': () => [],
  'inbox:list': (a) =>
    inbox
      .filter((i) => !!i.n.doneAt === !!a.done && (a.done || !asleep(i)))
      .map((i) => ({ ...i, older: !a.done && i.n.kind === 'question' && Date.now() - i.n._creationTime > STALE }))
      .sort((x, y) => (a.done ? (y.n.doneAt ?? 0) - (x.n.doneAt ?? 0) : 0)),
  'inbox:snoozed': () =>
    inbox
      .filter((i) => !i.n.doneAt && asleep(i))
      .map((i) => ({ ...i, older: false }))
      .sort((x, y) => x.n.snoozedUntil - y.n.snoozedUntil),
  // One dot per row with something unread: items of a source are one row, and stale questions do not count.
  'inbox:badgeCounts': () => ({ unreadOther: answers['inbox:unreadCount']({}), waiting: 0 }),
  'inbox:unreadCount': () =>
    new Set(inbox.filter((i) => !i.n.doneAt && !i.n.readAt && !asleep(i) && !(i.n.kind === 'question' && Date.now() - i.n._creationTime > STALE)).map((i) => i.source.key)).size,
  'messages:list': (a) => ({
    page: messages
      .filter((m) => m.message.channelId === a.channelId)
      .sort((a, b) => b.message._creationTime - a.message._creationTime),
    isDone: true,
    continueCursor: '',
  }),
  'messages:threads': (a) => ({
    page: messages
      .filter((m) => m.message.channelId === a.channelId && m.message.replyCount)
      .sort((a, b) => (b.message.lastReplyAt ?? 0) - (a.message.lastReplyAt ?? 0)),
    isDone: true,
    continueCursor: '',
  }),
  'messages:channel': (a) => ({ channel: channels.find((c) => c._id === a.channelId) ?? channels[0], canPost: true }),
  'messages:thread': (a) => {
    if (threads.has(a.rootId)) return threads.get(a.rootId);
    const root = messages.find((m) => m.message._id === a.rootId) ?? messages[1];
    const thread = {
      root,
      replies: [
        ...Array.from({ length: 16 }, (_, i) =>
          msg(
            root.message.channelId,
            i % 2 ? 'mmaya00000' : 'msam000000',
            'Review ' +
              (i + 1) +
              ': checked the smaller screen layout and recorded the remaining feedback in the launch checklist.',
            (30 - i) * min,
            { parentId: root.message._id },
          ),
        ),
        msg(
          root.message.channelId,
          'mclaude000',
          'The fixes are ready for review. I have added the remaining checks to the issue.',
          4 * min,
          { parentId: root.message._id },
        ),
        msg(
          root.message.channelId,
          'mmaya00000',
          'Thanks. All eighteen checks are recorded in the launch checklist; I will review the final pass this afternoon.',
          2 * min,
          { parentId: root.message._id },
        ),
      ],
    };
    threads.set(a.rootId, thread);
    return thread;
  },
  'issues:list': () => {
    const count = (status: string) => issues.filter((i) => i.status === status).length;
    const column = (status: string) => ({ shown: count(status), total: count(status) });
    return { rows: issues.map(issueRow), labels: [], canEdit: true, canComment: true, truncated: false, columns: { done: column('done'), canceled: column('canceled') }, reviewRounds: 2, triage: 0 };
  },
  'issues:mine': () =>
    issues
      .slice(0, 5)
      .map((issue) => ({
        issue,
        key: `RG-${issue.number}`,
        project: { _id: 'p_vale', name: 'ResumeGuru', color: '#0e7490' },
      })),
  'issues:get': (a) => {
    const source = issues.find((i) => i._id === a.issueId) ?? issues[8];
    const pdf = source._id === 'i30';
    const issue = {
      ...source,
      description: pdf
        ? "The final line of a student's CV disappears from the A4 PDF when several sections run onto a second page.\n\n- Keep the last line on the page\n- Check A4 and Letter on every template\n- Match the download to the preview"
        : 'Stripe sometimes sends the same webhook twice when our handler is slow.\n\n- Make the handler idempotent\n- Retry failed deliveries with backoff\n- Log every attempt',
    };
    return {
      ...issueRow(issue),
      creator: person('mrohan0000'),
      activity: [
        {
          entry: {
            _id: 'a1',
            _creationTime: NOW - 9 * hour,
            issueId: issue._id,
            authorId: 'mscout0000',
            kind: 'change',
            body: 'set priority to Urgent',
          },
          author: person('mscout0000'),
          names: {},
        },
        {
          entry: {
            _id: 'a2',
            _creationTime: NOW - 40 * min,
            issueId: issue._id,
            authorId: 'mrohan0000',
            kind: 'comment',
            body: pdf
              ? 'The second page loses the final project name. Let us fix it before launch.'
              : 'The duplicate charges came from this. Let us fix it before launch.',
          },
          author: person('mrohan0000'),
          names: {},
        },
        {
          entry: {
            _id: 'a3',
            _creationTime: NOW - 5 * min,
            issueId: issue._id,
            authorId: 'mclaude000',
            kind: 'comment',
            body: pdf
              ? 'Opened **#128**: every line now appears in the preview and the A4 and Letter downloads. Tests pass.'
              : 'Opened **#128**: the handler now stores the event id and skips repeats. Tests pass.',
          },
          author: person('mclaude000'),
          names: {},
        },
      ],
      tickers: {},
      canEdit: true,
      canComment: true,
    };
  },
  'docs:list': () => ({ docs: docsMeta, canEdit: true }),
  'docs:get': (a) => {
    const d = docsMeta.find((x) => x._id === a.docId) ?? docsMeta[0];
    return {
      doc: {
        ...d,
        workspaceId: 'ws1',
        markdown: '',
        createdBy: 'mmaya00000',
        updatedBy: 'mmaya00000',
        archived: false,
      },
      canEdit: true,
      canComment: true,
    };
  },
  'boards:list': () => ({ boards, canEdit: true }),
  'boards:load': () => ({
    _id: 'b1',
    name: 'ResumeGuru journey map',
    theme: 'paper',
    projectId: 'p_vale',
    board: boardJson,
    snapshotAt: 0,
    canEdit: true,
    me: 'mrohan0000',
  }),
  'boards:ops': () => [],
  'boards:media': () => ({}),
  'runRequests:list': () => [],
  'approvals:list': () => [],
  'runs:list': () => runs,
  'runs:output': ({ runId }) => ({ tail: runId === 'r2' ? triage : (runs.find((r) => r.run._id === runId)?.run.tail ?? null) }),
  'liveSessions:mine': () => [
    { _id: 'ls1', agentId: 'mclaude000', cli: 'claude', handle: '7f3a', cwd: 'krnl-os', startedAt: NOW - 50 * 60_000, lastSeenAt: NOW - 30_000 },
    { _id: 'ls2', agentId: 'mclaude000', cli: 'claude', handle: '9b2c', cwd: 'what-changed', startedAt: NOW - 5 * 3600_000, lastSeenAt: NOW - 2 * 3600_000 },
  ],
  // Add ?runs=limit to the URL to see the Agents page when every run limit is used up.
  'runLimits:availability': () =>
    ['mclaude000', 'mscout0000'].map((agentId) => ({
      agentId,
      access: new URLSearchParams(window.location.search).get('runs') === 'limit'
        ? {
            allowed: false,
            reason:
              'You have used your 20 runs on macbook in the last 24 hours; the next run becomes available 17 Oct 2026, 09:40 UTC. Ask Maya Chen to change your limit on the Agents page.',
            used: 20,
            usageCapped: false,
            limit: 20,
            remaining: 0,
          }
        : { allowed: true, used: 3, usageCapped: false, limit: null, remaining: null },
      runner: true,
      device: 'rog',
    })),
  'keys:list': () => [
    {
      _id: 'k1',
      label: 'MacBook',
      hint: '7Q4X',
      perms: ALL,
      lastUsedAt: NOW - min,
      revoked: false,
      createdAt: NOW - 20 * day,
      agents: ['claude-opus@rog · krnl-os orchestrator'],
    },
  ],
  'keys:pairing': () => ({ state: 'waiting', found: [] }),
  'rooms:listCodes': () => [
    { _id: 'rc1', display: 'KRNL-7Q4X', role: 'member', perms: ALL, uses: 3, revoked: false, createdAt: NOW - 5 * day },
    {
      _id: 'rc2',
      display: 'RG-2M9K',
      projectId: 'p_vale',
      projectName: 'ResumeGuru',
      role: 'guest',
      perms: ALL,
      uses: 1,
      maxUses: 5,
      revoked: false,
      createdAt: NOW - 2 * day,
    },
  ],
  'search:all': (a) =>
    a.q
      ? [
          ...issues.map((issue) => ({
            kind: 'issue',
            id: issue._id,
            title: issue.title,
            sub: `RG-${issue.number} · ResumeGuru`,
            projectId: 'p_vale',
          })),
          ...docsMeta.map((doc) => ({
            kind: 'doc',
            id: doc._id,
            title: doc.title,
            sub: 'Document · ResumeGuru',
            projectId: 'p_vale',
          })),
          ...boards.map((board) => ({
            kind: 'board',
            id: board._id,
            title: board.name,
            sub: 'Canvas · ResumeGuru',
            projectId: 'p_vale',
          })),
        ]
      : [],
  'history:projects': () => HP.map(([name, sessions]) => ({ name, sessions })),
  'history:facets': () => ({ kinds: KINDS, outcomes: OUTCOMES, topics: TOPICS }),
  'history:list': () => ({
    page: historySessions
      .slice(0, 40)
      .map((s) => ({
        ...s,
        _id: s.id,
        messageCount: s.messages,
        summary: 'Reviewed the options and agreed the next steps with the team.',
      })),
    isDone: true,
    continueCursor: '',
  }),
  'history:search': ({ q }: Any) => {
    const t = String(q).toLowerCase();
    const sessions = historySessions.filter((x) => x.title.toLowerCase().includes(t)).slice(0, 4);
    return {
      sessions: sessions.map((x) => ({ sessionId: x.id, title: x.title, project: x.project, source: x.source, summary: `Talked through the ${t} and settled on the smaller change.`, kind: x.kind, outcome: x.outcome, topic: x.topic, endedAt: x.endedAt })),
      items: historyItems.filter((i) => i.text.toLowerCase().includes(t)).slice(0, 4).map((i) => {
        const x = historySessions.find((y) => y.id === i.session);
        return { id: i.id, sessionId: i.session, seq: i.seq, type: i.type, text: i.text, state: i.state, flagged: i.flagged, project: x.project, topic: x.topic, at: x.endedAt, title: x.title };
      }),
      messages: sessions.slice(0, 3).map((x, k) => ({ sessionId: x.id, seq: k * 2, role: k % 2 ? 'assistant' : 'user', at: x.endedAt, text: `Can we look at the ${t} again? The last change broke the export on Safari.`, title: x.title, project: x.project, source: x.source })),
    };
  },
  'history:map': () => historySessions,
  'historyWeb:mapItemsAll': () => historyItems,
  'history:messages': ({ sessionId }: Any) => {
    const s = historySessions.find((x) => x.id === sessionId);
    if (!s) return null;
    return {
      session: {
        ...s,
        _id: s.id,
        heading: undefined,
        summary:
          'Worked through the options, compared the two approaches and settled on the smaller change. Left the migration for later.',
        messageCount: s.messages,
        conf: { kind: 0.9, outcome: 0.55, topic: 0.82 },
        startedAt: s.endedAt - 3600000,
        branch: 'main',
      },
      parent: null,
      children: [],
      from: 0,
      next: Math.min(s.messages, HISTORY_CHAT.length),
      prev: 0,
      messages: HISTORY_CHAT.slice(0, s.messages).map((text, seq) => ({
        seq,
        role: seq % 2 ? 'assistant' : 'user',
        at: s.endedAt - (HISTORY_CHAT.length - seq) * 90000,
        text,
      })),
      items: historyItems
        .filter((i) => i.session === sessionId)
        .map((i) => ({ type: i.type, seq: i.seq, text: i.text, state: i.state, flagged: i.flagged })),
    };
  },
};

// ---- History: a sample shaped like a real one (15 projects, ~140 sessions, ~1.2k decisions and open items).
Object.assign(answers, databaseAnswers);
const hRand = (() => {
  let a = 7;
  return () => {
    a = (a * 1664525 + 1013904223) % 4294967296;
    return a / 4294967296;
  };
})();
const HP: [string, number][] = [
  ['General', 44],
  ['ResumeGuru-Website', 29],
  ['notes', 16],
  ['marketing-site', 13],
  ['krnl-studio', 10],
  ['mobile-app', 6],
  ['krnl-os', 6],
  ['home-server', 3],
  ['studio-site', 3],
  ['hiring-tool', 3],
  ['krnl', 2],
  ['atlas', 1],
  ['field-sales', 1],
  ['after-dark', 1],
];
const TOPICS = [
  'Pricing page copy',
  'Stripe webhooks',
  'Onboarding emails',
  'Resume templates',
  'SEO audit',
  'Deploy pipeline',
  'Design tokens',
  'Auth and sessions',
  'Search ranking',
  'Invoice export',
  'Agent runner',
  'Landing performance',
];
const KINDS = ['build', 'debug', 'research', 'plan', 'review'];
const OUTCOMES = ['shipped', 'abandoned', 'blocked', 'explored'];
const WORDS = [
  'ship the',
  'move to',
  'drop the',
  'use the',
  'rename the',
  'cache the',
  'split the',
  'defer the',
  'fix the',
  'keep the',
];
const THINGS = [
  'signup flow',
  'pricing table',
  'webhook retries',
  'resume parser',
  'token scale',
  'queue worker',
  'sitemap',
  'billing page',
  'search index',
  'agent hooks',
  'cron job',
  'hero section',
];
export const historySessions: Any[] = [];
const HISTORY_CHAT = [
  'The pricing table wraps badly at 1024. Can you look at why the third column drops?',
  'The grid uses a fixed min width of 340 px per column, so at 1024 three columns plus the gutters overflow. I changed it to minmax(0, 1fr) and moved the badge under the price.',
  'Good. Does the annual toggle still line up?',
  'Yes. I also checked 390: the cards stack and the toggle stays sticky above them.',
  'Ship it, and leave the comparison table for the next pass.',
  'Done. Pushed to the branch and opened the pull request.',
];
export const historyItems: Any[] = [];
HP.forEach(([project, n], pi) => {
  const topics = TOPICS.slice(pi % 5, (pi % 5) + Math.max(1, Math.min(6, Math.ceil(n / 5))));
  for (let i = 0; i < n; i++) {
    const id = `h${pi}x${i}`.padEnd(32, "0"); // the shape of a real id (lib/ids.ts), so a session opens
    const topic = topics[Math.floor(hRand() * topics.length)];
    const thing = THINGS[Math.floor(hRand() * THINGS.length)];
    historySessions.push({
      id,
      title: `${WORDS[Math.floor(hRand() * WORDS.length)]} ${thing} (${project} #${i + 1})`,
      project,
      source: hRand() > 0.3 ? 'claude' : 'codex',
      topic: hRand() > 0.08 ? topic : undefined,
      kind: KINDS[Math.floor(hRand() * KINDS.length)],
      outcome: OUTCOMES[Math.floor(hRand() * OUTCOMES.length)],
      flagged: hRand() > 0.9,
      endedAt: Date.now() - Math.floor(hRand() * 90) * 86400000,
      messages: 2 + Math.floor(hRand() * 120),
    });
    const k = Math.floor(hRand() * 14);
    for (let j = 0; j < k; j++)
      historyItems.push({
        id: `${id}_i${j}`,
        session: id,
        type: hRand() > 0.45 ? 'decision' : 'open',
        seq: j * 3 + 1,
        text: `${WORDS[Math.floor(hRand() * WORDS.length)]} ${THINGS[Math.floor(hRand() * THINGS.length)]} before the next release`,
        state: hRand() > 0.85 ? 'resolved' : undefined,
        flagged: hRand() > 0.93,
      });
  }
});

Object.assign(answers, knowledgeAnswers({ NOW }));
if (filesOn) Object.assign(answers, fileAnswers);

export function answer(name: string, args: Any) {
  const f = answers[name];
  if (!f) {
    console.warn('[preview] no fixture for', name);
    return null;
  }
  return f(args);
}

/** Local preview interactions. This module is excluded from the production app. */
export function previewMutation(name: string, args: Any): Any {
  if (name === 'messages:deliver') return { id: previewMutation('messages:send', args), notTold: [], nobodyTold: false };
  if (name === 'messages:edit') return { notTold: [], nobodyTold: false };
  if (name === 'messages:send') {
    const item = msg(args.channelId, args.authorId ?? 'mrohan0000', args.body, 0, {
      parentId: args.parentId,
      needsReply: args.needsReply,
    });
    if (args.parentId) answers['messages:thread']({ rootId: args.parentId }).replies.push(item);
    else messages.unshift(item);
    window.dispatchEvent(new Event('atlas-preview-update'));
    return item.message._id;
  }
  if (name.startsWith('inbox:')) return inboxMutation(name, args);
  if (name === 'rooms:createCode') return { display: 'KRNL-7Q4X' };
  if (name === 'keys:startPairing') return { pairingId: 'preview-pairing', code: 'PREVIEW-ONLY' };
  return null;
}
window.addEventListener('atlas-preview-incoming', ((event: CustomEvent) => {
  previewMutation('messages:send', { ...event.detail, authorId: 'mmaya00000' });
}) as EventListener);
