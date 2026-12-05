import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { useConvex } from 'convex/react';
import type { IssueRef } from './issueKeys';

const NONE: ReadonlyMap<string, IssueRef> = new Map();

/** The issues the keys name that this reader may see, kept live. Empty while loading, and empty for good where the
 *  backend has no `issues:keys` (the TypeScript one): the keys then stay plain text and nothing is thrown. */
export function useIssueKeys(workspaceId: string, keys: string[]): ReadonlyMap<string, IssueRef> {
  const client = useConvex();
  const wanted = keys.join(' ');
  const args = useMemo(() => ({ workspaceId, keys: wanted.split(' ') }), [workspaceId, wanted]);
  const subscribe = useCallback((cb: () => void) => client.subscribe('issues:keys', args, cb), [client, args]);
  const get = useCallback(() => {
    const now = client.current('issues:keys', args);
    return now.loaded && !now.error && Array.isArray(now.value) ? (now.value as IssueRef[]) : undefined;
  }, [client, args]);
  const rows = useSyncExternalStore(subscribe, get, get);
  return useMemo(() => (rows ? new Map(rows.map((r) => [r.key, r])) : NONE), [rows]);
}
