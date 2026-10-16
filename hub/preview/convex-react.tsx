/* Stand-in for convex/react in the design preview: every query answers from
   fixtures.ts, every mutation resolves without doing anything. */
import { useMemo, useSyncExternalStore, type ReactNode } from 'react';
import { getFunctionName } from 'convex/server';
import { answer, previewMutation } from './fixtures';
import { signedIn } from './authkit';

export class ConvexReactClient {
  constructor(_url?: string) {}
}

export function ConvexProviderWithAuth({ children }: { children: ReactNode; client?: unknown; useAuth?: unknown }) {
  return <>{children}</>;
}

export const useConvexAuth = () => ({ isLoading: false, isAuthenticated: signedIn });
export const Authenticated = ({ children }: { children: ReactNode }) => (signedIn ? <>{children}</> : null);
export const Unauthenticated = ({ children }: { children: ReactNode }) => (signedIn ? null : <>{children}</>);
export const AuthLoading = (_: { children: ReactNode }) => null;

type Any = any;

let revision = 0;
const listeners = new Set<() => void>();
window.addEventListener('atlas-preview-update', () => {
  revision++;
  listeners.forEach((fn) => fn());
});
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};
const snapshot = () => revision;

// `?fail=inbox:list` makes that query fail until "Try again" (the error boundaries' tests).
const failing = new Set(new URLSearchParams(window.location.search).getAll('fail'));

export function useQuery(ref: Any, args?: Any): Any {
  useSyncExternalStore(subscribe, snapshot);
  if (args === 'skip') return undefined;
  const name = getFunctionName(ref);
  if (failing.has(name)) throw new Error(`Preview: ${name} failed`);
  return answer(name, args ?? {});
}

export function usePaginatedQuery(ref: Any, args: Any): Any {
  useSyncExternalStore(subscribe, snapshot);
  const results = args === 'skip' ? [] : (answer(getFunctionName(ref), args)?.page ?? []);
  return { results, status: 'Exhausted', isLoading: false, loadMore: () => {} };
}

export function useMutation(ref: Any): Any {
  const name = getFunctionName(ref);
  return useMemo(() => {
    const fn: Any = async (args: Any) => previewMutation(name, args);
    fn.withOptimisticUpdate = () => fn;
    return fn;
  }, [name]);
}
// One client for the whole page, as the real client is: a new object per render would re-run effects.
const previewClient = {
  query: async (ref: Any, args: Any) => answer(getFunctionName(ref), args),
  prime: () => {},
  retryFailed: () => {
    failing.clear();
    window.dispatchEvent(new Event('atlas-preview-update'));
  },
  watchQuery: (ref: Any, args: Any) => ({
    localQueryResult: () => answer(getFunctionName(ref), args),
    onUpdate: () => () => {},
  }),
};
export const useConvex = () => previewClient;
export const useAction = useMutation;
