import { keep, readKept } from '@/memory/kept';
import type { Release } from './model';

/* A release being written, kept in this tab until it is saved or discarded. Leaving the page or a reload does not cost
   it. Signing out forgets it (src/memory/kept.ts). */

export type ReleaseDraft = Pick<Release, 'title' | 'summary' | 'body' | 'version' | 'kind' | 'audience' | 'entryIds'>;

export const keepRelease = (key: string, draft: ReleaseDraft | null) => keep(key, draft && JSON.stringify(draft));

export function keptRelease(key: string): ReleaseDraft | null {
  try {
    return JSON.parse(readKept(key) ?? 'null') as ReleaseDraft | null;
  } catch {
    return null;
  }
}
