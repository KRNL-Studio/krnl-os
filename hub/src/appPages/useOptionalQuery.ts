import { useCallback, useMemo, useRef, useSyncExternalStore } from 'react';
import { useConvex } from 'convex/react';
import { getFunctionName, type FunctionReference } from 'convex/server';
import { isMissingFunction } from './core';

export type OptionalResult<T> =
  | { status: 'loading' }
  | { status: 'ok'; value: T }
  /** The backend has no such function (the legacy hosted backend, for App Pages). */
  | { status: 'missing' }
  | { status: 'error'; error: Error };

type Snapshot = { value: unknown; error: Error | null; loaded: boolean };

/**
 * `useQuery`, live in the same way, that hands back a failure instead of throwing it. App Pages read core
 * functions that one backend lacks and databases that may be gone, and neither should take the page down.
 */
export function useOptionalQuery<Args extends Record<string, unknown>, T>(
  ref: FunctionReference<'query', 'public', Args, T>,
  args: Args | 'skip',
): OptionalResult<T> {
  const client = useConvex();
  const name = getFunctionName(ref);
  const key = args === 'skip' ? 'skip' : JSON.stringify(args);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- one stable object per key, so the subscription does not churn
  const stable = useMemo(() => args, [key]);
  const subscribe = useCallback(
    (changed: () => void) => (stable === 'skip' ? () => {} : client.subscribe(name, stable, changed)),
    [client, name, stable],
  );
  const last = useRef<Snapshot | null>(null);
  const read = useCallback((): Snapshot | null => {
    if (stable === 'skip') return null;
    const now = client.current(name, stable);
    const prev = last.current;
    if (!prev || prev.value !== now.value || prev.error !== now.error || prev.loaded !== now.loaded) last.current = now;
    return last.current;
  }, [client, name, stable]);
  const state = useSyncExternalStore(subscribe, read, read);
  if (!state) return { status: 'loading' };
  if (state.error)
    return isMissingFunction(state.error) ? { status: 'missing' } : { status: 'error', error: state.error };
  return state.loaded ? { status: 'ok', value: state.value as T } : { status: 'loading' };
}
