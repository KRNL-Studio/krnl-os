// How long an issue has waited. A file of its own, so that the Inbox starts without everything a view of issues can do.
/** How long an issue may sit In review, or In progress with nothing on its activity, before it is stale (KOB-129). */
export const STALE_MS = 3 * 24 * 60 * 60_000;
/** An issue waiting in Triage for longer than this has waited too long for a person to look at it (KOB-126). */
export const TRIAGE_STALE_MS = 2 * 24 * 60 * 60_000;

export type Aging = {
  status: string;
  statusAt?: number;
  updatedAt?: number;
  createdAt?: number;
  _creationTime: number;
};

/** When an issue entered its status. Issues filed before this was recorded count from when they were made. */
export const statusSince = (issue: Aging) => issue.statusAt ?? issue.createdAt ?? issue._creationTime;

/**
 * Since when a stale issue has been waiting: In review or Triage since it got there, or In progress since its last
 * activity. Null for an issue that is not stale, and for every other status.
 */
export function staleSince(issue: Aging, now: number): number | null {
  let since: number;
  if (issue.status === 'triage') return now - statusSince(issue) > TRIAGE_STALE_MS ? statusSince(issue) : null;
  if (issue.status === 'in_review') since = statusSince(issue);
  else if (issue.status === 'in_progress') since = Math.max(statusSince(issue), issue.updatedAt ?? 0);
  else return null;
  return now - since > STALE_MS ? since : null;
}
