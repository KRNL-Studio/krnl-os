/** The most issues one bulk change takes in a call (KOB-52). The screens refuse more, so one change's notices and runs are grouped once. */
export const BULK_MAX = 500;

/** The most issues one move takes in a call. Each is a dozen reads and writes, and 500 took over half the time a
 *  request may, so the screens send a bigger move a hundred at a time. */
export const MOVE_MAX = 100;
