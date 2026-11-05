/* issueViews: the saved views on a project's issues page. */

import { q } from './lib.mjs';

export default [q('issueViews:list', (s) => ({ projectId: s.project }))];
