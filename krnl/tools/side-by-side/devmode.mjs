/* devmode: an issue's pins, with none made. */

import { q } from './lib.mjs';

export default [q('devmode:issuePins', (s) => ({ issueId: s.i1 }))];
