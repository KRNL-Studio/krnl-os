/* Loading reads only, with no provisioning or remote actions. Configuration fields intentionally
   describe each backend: native docs has available:false/provisioning:null, and native releases
   has provisioning:null. Run against an unconfigured TS fixture for whole-answer equality.
   Stored-link and kept-row fixtures are covered by the Rust tests, without remote setup. */
import { by, m, missing, q, signIn } from './lib.mjs';

const read = (path) => q(path, (s) => ({ projectId: s.intproj }));
const both = () => [read('whatsTrue:status'), read('whatChanged:status')];
const perms = (issues, docs) => ({ chat: 'none', boards: 'none', agents: 'none', issues, docs });

export default [
  m('projects:create', (s) => ({ workspaceId: s.ws, name: 'Integration status' }), 'intproj'),
  ...both(),
  ...['whatsTrue:status', 'whatChanged:status'].map((path) => q(path, () => ({ projectId: missing(10012) }))),
  ...['whatsTrue:status', 'whatChanged:status'].map((path) => q(path, (s) => ({ projectId: s.ws }))),
  signIn('intview'),
  ...both().map((step) => by('intview', step)),
  ...[
    ['intdocs', 'none', 'view', 'member'],
    ['intissue', 'view', 'none', 'member'],
    ['intedit', 'edit', 'edit', 'member'],
    ['intread', 'view', 'view', 'member'],
    ['intadmin', 'edit', 'edit', 'admin'],
  ].flatMap(([who, issues, docs, role]) => [
    signIn(who),
    m('rooms:createCode', (s) => ({ workspaceId: s.ws, projectId: s.intproj, role, perms: perms(issues, docs) }), 'introom'),
    by(who, m('rooms:enter', (s) => ({ code: s.introom.display }))),
    ...both().map((step) => by(who, step)),
  ]),
];
