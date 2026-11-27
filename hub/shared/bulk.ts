/** The most issues one bulk change takes in a call (KOB-52). More goes through a background job (issueBulk.start), which still groups its notices and runs once. */
export const BULK_MAX = 500;

/** The most issues one piece of a background change takes. */
export function bulkJobPieceSize(): number {
  return BULK_MAX;
}

/** The most issues one background change takes (KOB-153). It goes on in pieces of BULK_MAX, and its Undo with it. */
export const BULK_JOB_MAX = 5000;

/** The most issues one move takes in a call. Each is a dozen reads and writes, and 500 took over half the time a
 *  request may, so the screens send a bigger move a hundred at a time. */
export const MOVE_MAX = 100;
