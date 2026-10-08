import { blocksToMarkdown } from './blocknote';
import { fail } from './access';

/** Fixed from the first write, rather than extended by each append: at most six
 * edit snapshots per hour for a continuous, single-author session. */
export const EDIT_SESSION_MS = 10 * 60_000;
export const RECENT_HISTORY_MS = 24 * 3_600_000;
export const OLD_HISTORY_BYTES = 16 * 1024 * 1024;

export type RevisionKind = 'created' | 'edit' | 'restore' | 'status';
export type RevisionMetadata = {
  revision: number;
  createdBy: string;
  createdAt: number;
  updatedAt?: number;
  kind?: RevisionKind;
  reason?: string;
  restoredFrom?: number;
  protected?: boolean;
};

/** New snapshots keep exact rich blocks. Legacy Markdown-only snapshots remain readable. */
export function revisionContent<T extends { markdown?: string; blocks?: unknown }>(
  snapshot: T,
): T & { markdown: string } {
  if (snapshot.markdown !== undefined) return { ...snapshot, markdown: snapshot.markdown };
  if (!Array.isArray(snapshot.blocks)) fail('conflict', 'Revision content is missing');
  return { ...snapshot, markdown: blocksToMarkdown(snapshot.blocks) };
}

export function isRestoreRevision(snapshot: RevisionMetadata) {
  return snapshot.kind === 'restore' || /restore/i.test(snapshot.reason ?? '');
}

/** Protected checkpoints are exceptions to the hourly cap. Keep both the
 * restore event and its source, including sources named by legacy reasons. */
export function retainedRevisions<T extends RevisionMetadata>(rows: T[]): Set<number> {
  const sorted = [...rows].sort((a, b) => a.revision - b.revision);
  const keep = new Set<number>();
  if (!sorted.length) return keep;
  keep.add(sorted[0].revision);
  keep.add(sorted[sorted.length - 1].revision);
  const hourly = new Map<string, number>();
  for (const row of sorted) {
    if (isRestoreRevision(row) || row.kind === 'status' || row.protected) {
      keep.add(row.revision);
      const source = row.restoredFrom ?? Number(row.reason?.match(/restore revision (\d+)/i)?.[1]);
      if (Number.isSafeInteger(source) && source > 0) keep.add(source);
    } else {
      hourly.set(JSON.stringify([row.createdBy, Math.floor(row.createdAt / 3_600_000)]), row.revision);
    }
  }
  for (const revision of hourly.values()) keep.add(revision);
  return keep;
}
