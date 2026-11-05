/* projects: the refusals. setup.mjs makes the projects. */

import { m } from './lib.mjs';

export default [m('projects:create', (s) => ({ workspaceId: s.ws, name: '   ' }))];
