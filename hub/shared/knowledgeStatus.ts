// What a page's review status means right now, for the server and the app alike.

export type DocStatus = 'draft' | 'in_review' | 'approved' | 'superseded';
/** A stored status, or an approval whose review date has passed. */
export type ShownStatus = DocStatus | 'review_overdue';

/** An approval holds until the page's review date. After that it is shown as overdue, not approved. */
export function shownStatus(doc: { status?: DocStatus; reviewDueAt?: number }, now: number): ShownStatus {
  const status = doc.status ?? 'draft';
  return status === 'approved' && doc.reviewDueAt !== undefined && doc.reviewDueAt <= now ? 'review_overdue' : status;
}
