/* reviews: an issue's reviews, with none made. */

import { q } from './lib.mjs';

export default [q('reviews:list', (s) => ({ issueId: s.i1 }))];
