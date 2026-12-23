import { keep, readKept } from '@/memory/kept';
import type { Doing } from './IssueSheet';

/* A description being written, kept in this tab until it is saved or cancelled. Closing the issue, going to the next one
   or a reload does not cost it. Signing out forgets it (src/memory/kept.ts). */

const keyOf = (memberId: string, issueId: string) => `issue.${memberId}.${issueId}`;

/** Keeps the words with the revision they started from. Null forgets them. */
export function keepDescription(memberId: string, issueId: string, draft: { text: string; revision: number } | null) {
  keep(keyOf(memberId, issueId), draft && JSON.stringify(draft));
}

export function keptDescription(memberId: string, issueId: string): Extract<Doing, { what: 'write' }> | null {
  try {
    const draft = JSON.parse(readKept(keyOf(memberId, issueId)) ?? 'null') as {
      text?: unknown;
      revision?: unknown;
    } | null;
    if (typeof draft?.text !== 'string' || typeof draft.revision !== 'number') return null;
    return { what: 'write', text: draft.text, kept: { revision: draft.revision } };
  } catch {
    return null;
  }
}
