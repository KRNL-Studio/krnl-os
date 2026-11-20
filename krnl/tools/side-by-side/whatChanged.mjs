/* whatChanged: the calls that answer before what changed? is asked, on a project made here. Both
   backends must run unconfigured: no WHAT_CHANGED_ENCRYPTION_KEY (the core's sealing key is unset,
   D5) and no provisioning (D4), so products and enable answer not_configured and no link is made.
   A link that reaches what changed? needs a stand-in service, so a linked product, commands through
   it and unlinking it are covered by the Rust tests (what_changed/links_tests.rs).

   captureIssue is called only where it refuses before reading ATLAS_PUBLIC_URL: today's backend in
   the verify instance has one and the core has none yet (KOB-325), so the public-URL refusal itself
   is a Rust test. whatChanged:status is integrationStatus.mjs's. */
import { by, m, missing, NO_ISSUE, NO_PROJECT, signIn, step } from './lib.mjs';

const act = (path, args, keep) => step('action', path, args, keep);
/** The args `more(state)` gives, for the project made here. */
const on = (more = () => ({})) => (s) => ({ projectId: s.wcProject, ...more(s) });
const perms = (issues, docs) => ({ chat: 'none', boards: 'none', agents: 'none', issues, docs });

export default [
  m('projects:create', (s) => ({ workspaceId: s.ws, name: 'What changed side' }), 'wcProject'),
  // Nothing linked: nothing to unlink and no product to send a command to.
  act('whatChanged:unlink', on()),
  act('whatChanged:unlink', on(() => ({ productId: 'prod_absent' }))),
  act('whatChanged:command', on(() => ({ command: 'workspace.get', args: {} }))),
  act('whatChanged:command', on(() => ({ command: 'release.publish', args: { id: 'release' } }))),
  act('whatChanged:command', on(() => ({ command: 'entry.create', args: { title: 'Forged', sources: [{ type: 'krnl', id: 'issue:1' }] } }))),
  // A link refused before what changed? is asked: its product and token first, then its origin.
  ...[
    { productId: ' ', token: 'wc_side' },
    { productId: 'x'.repeat(201), token: 'wc_side' },
    { productId: 'prod_side', token: '' },
  ].map((a) => act('whatChanged:link', on(() => ({ origin: 'https://changes.krnl.studio', ...a })))),
  ...[
    'https://elsewhere.example.com',
    'http://changes.krnl.studio',
    'https://changes.krnl.studio/api',
    'https://u:p@changes.krnl.studio',
    'https://changes.krnl.studio?next=1',
    'changes.krnl.studio',
  ].map((origin) => act('whatChanged:link', on(() => ({ origin, productId: 'prod_side', token: 'wc_side' })))),
  // Enable releases is off (D4): products is not set up, and enable stops at the sealing key (D5) after
  // checking its arguments.
  act('whatChanged:products', on()),
  act('whatChanged:enable', on(() => ({ workspaceId: 'personal', slug: 'side-product' }))),
  act('whatChanged:enable', on(() => ({ workspaceId: 'personal', productId: 'prod_side', timezone: 'Asia/Kolkata' }))),
  ...[
    { workspaceId: ' ' },
    { workspaceId: 'w', productId: '' },
    { workspaceId: 'w', slug: 'Side' },
    { workspaceId: 'w', slug: '-side' },
    { workspaceId: 'w', name: ' \n ' },
  ].map((a) => act('whatChanged:enable', on(() => a))),
  // A capture, where it refuses before the public URL is read.
  m('issues:create', on(() => ({ title: 'Not done yet', status: 'in_review' })), 'wcOpen'),
  act('whatChanged:captureIssue', on((s) => ({ issueId: s.wcOpen.id }))),
  act('whatChanged:captureIssue', on(() => ({ issueId: NO_ISSUE }))),
  // Someone who can view the project but not manage its links.
  signIn('wcview'),
  m('rooms:createCode', (s) => ({ workspaceId: s.ws, projectId: s.wcProject, role: 'member', perms: perms('view', 'view') }), 'wcRoom'),
  by('wcview', m('rooms:enter', (s) => ({ code: s.wcRoom.display }))),
  ...['whatChanged:products', 'whatChanged:unlink'].map((path) => by('wcview', act(path, on()))),
  by('wcview', act('whatChanged:enable', on(() => ({ workspaceId: 'personal' })))),
  by('wcview', act('whatChanged:link', on(() => ({ origin: 'https://elsewhere.example.com', productId: 'prod_side', token: 'wc_side' })))),
  by('wcview', act('whatChanged:captureIssue', on((s) => ({ issueId: s.wcOpen.id })))),
  by('wcview', act('whatChanged:command', on(() => ({ command: 'workspace.get', args: {} })))),
  // A project that is not there, and an id of another table.
  ...['whatChanged:unlink', 'whatChanged:products'].map((path) => act(path, () => ({ projectId: NO_PROJECT }))),
  act('whatChanged:unlink', (s) => ({ projectId: s.ws })),
  act('whatChanged:captureIssue', on(() => ({ issueId: missing(10012) }))),
];
