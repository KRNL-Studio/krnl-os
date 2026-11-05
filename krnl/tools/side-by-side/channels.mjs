/* channels: a name that differs from an existing channel's only in case. setup.mjs makes the first. */

import { m } from './lib.mjs';

export default [m('channels:create', (s) => ({ workspaceId: s.ws, projectId: s.project, name: 'launch room' }))];
