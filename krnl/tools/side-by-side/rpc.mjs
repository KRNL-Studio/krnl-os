/* /api/rpc itself: a function no module has. It is reported under the name it calls, "nothing". */

import { q } from './lib.mjs';

export default [q('nothing:here', () => ({}))];
