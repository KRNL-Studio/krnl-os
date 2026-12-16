import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { useConvex } from 'convex/react';
import type { IssueRef } from './issueKeys';

/** What `useIssueKeys` gives until `issues:keys` answers, and for good where it never does. */
export const UNANSWERED: ReadonlyMap<string, IssueRef> = new Map();

/** The issues the keys name that this reader may see, kept live. Empty while loading, and empty for good where the
 *  backend has no `issues:keys` (the TypeScript one): the keys then stay plain text and nothing is thrown. With no
 *  keys, or no workspace, nothing is asked: a page with no keys costs no subscription. */
export function useIssueKeys(workspaceId: string, keys: string[]): ReadonlyMap<string, IssueRef> {
  const client = useConvex();
  const wanted = workspaceId ? keys.join(' ') : '';
  const args = useMemo(() => ({ workspaceId, keys: wanted ? wanted.split(' ') : [] }), [workspaceId, wanted]);
  const subscribe = useCallback(
    (cb: () => void) => (args.keys.length ? client.subscribe('issues:keys', args, cb) : () => {}),
    [client, args],
  );
  const get = useCallback(() => {
    if (!args.keys.length) return undefined;
    const now = client.current('issues:keys', args);
    return now.loaded && !now.error && Array.isArray(now.value) ? (now.value as IssueRef[]) : undefined;
  }, [client, args]);
  const rows = useSyncExternalStore(subscribe, get, get);
  return useMemo(() => (rows ? new Map(rows.map((r) => [r.key, r])) : UNANSWERED), [rows]);
}
