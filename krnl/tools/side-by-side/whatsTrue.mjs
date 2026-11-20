/* what's true? actions as the desktop has them: no sealing key and no provisioning (krnl/DECISIONS.md),
   so each action stops at its first refusal or at the configuration it lacks (`not_configured`), and
   nothing is asked of what's true?. Run against an unconfigured TS fixture (no WHATS_TRUE_ENCRYPTION_KEY,
   no WHATS_TRUE_ORIGIN) for whole-answer equality. A project here has no link, so unlink answers that
   nothing was revoked and overview that docs are not linked. Links, the reads behind them and links an
   import brought are covered by the Rust tests, against a route table. */
import { by, m, missing, q, signIn, step } from './lib.mjs';

const act = (path, args, keep) => step('action', path, args, keep);
const project = (s) => ({ projectId: s.wtProject });
const enable = (extra = {}) => act('whatsTrue:enable', (s) => ({ ...project(s), workspaceId: 'ws_acme', ...extra }));
const link = (origin, token) => act('whatsTrue:link', (s) => ({ ...project(s), origin, token }));
const TRUE = 'https://true.krnl.studio';
const TOKEN = `wt_${'a'.repeat(64)}`;
const perms = (issues, docs) => ({ chat: 'none', boards: 'none', agents: 'none', issues, docs });
const each = (who) => [
  by(who, q('whatsTrue:status', project)),
  by(who, act('whatsTrue:products', project)),
  by(who, enable()),
  by(who, link(TRUE, TOKEN)),
  by(who, act('whatsTrue:unlink', project)),
  by(who, act('whatsTrue:overview', project)),
];

export default [
  m('projects:create', (s) => ({ workspaceId: s.ws, name: 'Docs kept true' }), 'wtProject'),
  q('whatsTrue:status', project),
  // The owner: refusals of the arguments first, in TS order, then the configuration.
  act('whatsTrue:products', project),
  enable(),
  enable({ workspaceId: ' ' }),
  enable({ workspaceId: 'w'.repeat(201) }),
  enable({ productId: '' }),
  enable({ productId: 'p'.repeat(201) }),
  enable({ slug: 'Not a slug' }),
  enable({ slug: 'a' }),
  enable({ slug: 'a'.repeat(61) }),
  enable({ name: ' \n ' }),
  enable({ name: 'Guide', slug: 'guide' }),
  enable({ productId: 'prd_1' }),
  link(TRUE, 'not a token'),
  link(TRUE, `wt_${'A'.repeat(64)}`),
  link('https://evil.example', TOKEN),
  link('http://true.krnl.studio', TOKEN),
  link(`${TRUE}/docs`, TOKEN),
  link(`${TRUE}/?x=1`, TOKEN),
  link('https://user@true.krnl.studio', TOKEN),
  link('not an address', TOKEN),
  link(` ${TRUE}/ `, ` ${TOKEN} `),
  act('whatsTrue:unlink', project),
  act('whatsTrue:overview', project),
  // Projects that are not there, and ids of another table.
  ...['whatsTrue:products', 'whatsTrue:enable', 'whatsTrue:link', 'whatsTrue:unlink', 'whatsTrue:overview'].flatMap((path) => [
    act(path, () => ({ projectId: missing(10012), workspaceId: 'ws_acme', origin: TRUE, token: TOKEN })),
    act(path, (s) => ({ projectId: s.ws, workspaceId: 'ws_acme', origin: TRUE, token: TOKEN })),
  ]),
  // Arguments the validators refuse.
  act('whatsTrue:enable', project),
  act('whatsTrue:enable', (s) => ({ ...project(s), workspaceId: 'ws_acme', productId: null })),
  act('whatsTrue:link', (s) => ({ ...project(s), origin: TRUE })),
  act('whatsTrue:unlink', (s) => ({ ...project(s), extra: true })),
  act('whatsTrue:overview', () => ({})),
  // Someone outside the workspace, then members who cannot see the project's knowledge, can but do not
  // manage, and an admin who can only view it.
  signIn('wtout'),
  ...each('wtout'),
  ...[
    ['wtnone', 'edit', 'none', 'member'],
    ['wtedit', 'edit', 'edit', 'member'],
    ['wtadmin', 'none', 'view', 'admin'],
  ].flatMap(([who, issues, docs, role]) => [
    signIn(who),
    m('rooms:createCode', (s) => ({ workspaceId: s.ws, projectId: s.wtProject, role, perms: perms(issues, docs) }), 'wtRoom'),
    by(who, m('rooms:enter', (s) => ({ code: s.wtRoom.display }))),
    ...each(who),
  ]),
];
