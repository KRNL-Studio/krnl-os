/* runLimits: what the shell asks for on every page. */

import { q } from './lib.mjs';

export default [q('runLimits:availability', (s) => ({ workspaceId: s.ws, refreshAt: 0 }))];
