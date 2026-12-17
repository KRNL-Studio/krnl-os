import { useCallback, useEffect, useMemo, useReducer, useRef, useSyncExternalStore } from 'react';
import { useConvex } from 'convex/react';
import { getFunctionName, type FunctionReference } from 'convex/server';
import { isMissingFunction } from './core';
import { knownMissing, missingUntil, onForgetMissing, rememberMissing } from './missing';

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
 * A backend that said it has no such function is not asked again while that answer holds (missing.ts).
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
  const missing = stable !== 'skip' && knownMissing(client, name);
  const skip = stable === 'skip' || missing;
  // While "not here" is held, nothing is asked, so nothing would ever change this page. It looks again when the answer
  // runs out, and when every answer is forgotten (the network back, the tab waking): then it asks once more.
  const [looks, lookAgain] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (!missing) return;
    const stop = onForgetMissing(lookAgain);
    const until = missingUntil(client, name);
    const timer = until === undefined ? undefined : setTimeout(lookAgain, Math.max(0, until - Date.now()));
    return () => {
      stop();
      clearTimeout(timer);
    };
    // `looks`: a timer that fires a moment early finds the answer still held, and waits again.
  }, [missing, client, name, looks]);
  // A "not here" is remembered only when it comes while this hook is asking. One the client already held when the
  // hook started may be from before the backend changed (a cutover), so it is shown but not remembered.
  const subscribe = useCallback(
    (changed: () => void) =>
      skip
        ? () => {}
        : client.subscribe(name, stable, () => {
            if (isMissingFunction(client.current(name, stable).error)) rememberMissing(client, name);
            changed();
          }),
    [client, name, stable, skip],
  );
  const last = useRef<Snapshot | null>(null);
  const read = useCallback((): Snapshot | null => {
    if (skip) return null;
    const now = client.current(name, stable);
    const prev = last.current;
    if (!prev || prev.value !== now.value || prev.error !== now.error || prev.loaded !== now.loaded) last.current = now;
    return last.current;
  }, [client, name, stable, skip]);
  const state = useSyncExternalStore(subscribe, read, read);
  if (missing) return { status: 'missing' };
  if (!state) return { status: 'loading' };
  if (state.error) {
    return isMissingFunction(state.error) ? { status: 'missing' } : { status: 'error', error: state.error };
  }
  return state.loaded ? { status: 'ok', value: state.value as T } : { status: 'loading' };
}
