/* Stand-in for convex/react in the design preview: every query answers from
   fixtures.ts, every mutation resolves without doing anything. */
import { useMemo, useSyncExternalStore, type ReactNode } from 'react';
import { getFunctionName } from 'convex/server';
import { answer, previewMutation } from './fixtures';
import { signedIn } from './authkit';

export class ConvexReactClient {
  constructor(_url?: string) {}
  prefetch() {}
}

/** Another space's part of a page. The sample data has one space. */
export function ConvexProvider({ children }: { children: ReactNode; client?: unknown }) {
  return <>{children}</>;
}

export function ConvexProviderWithAuth({ children }: { children: ReactNode; client?: unknown; useAuth?: unknown }) {
  return <>{children}</>;
}

export const useConvexAuth = () => ({ isLoading: false, isAuthenticated: signedIn });
export const Authenticated = ({ children }: { children: ReactNode }) => (signedIn ? <>{children}</> : null);
export const Unauthenticated = ({ children }: { children: ReactNode }) => (signedIn ? null : <>{children}</>);
export const AuthLoading = (_: { children: ReactNode }) => null;

type Any = any;

/* The real client hands every render the same object until the data changes. fixtures.ts builds a new one per
   call, so a component that keeps the last answer it saw (`value !== kept` sets state) rendered forever: the
   issue list failed with "Too many re-renders". Answers are kept until the next `atlas-preview-update`. */
const answers = new Map<string, Any>();
const stableAnswer = (name: string, args: Any) => {
  const key = `${name}|${JSON.stringify(args)}`;
  if (!answers.has(key)) answers.set(key, answer(name, args));
  return answers.get(key);
};

let revision = 0;
const listeners = new Set<() => void>();
window.addEventListener('atlas-preview-update', () => {
  revision++;
  answers.clear();
  listeners.forEach((fn) => fn());
});
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};
const snapshot = () => revision;

// `?fail=inbox:list` makes that query fail until "Try again" (the error boundaries' tests).
const failing = new Set(new URLSearchParams(window.location.search).getAll('fail'));
// One error per name, as the real client keeps one: useOptionalQuery compares errors by identity, so a new
// one on every read never settles and React renders forever.
const failures = new Map<string, Error>();
const failure = (name: string) => {
  if (!failures.has(name)) failures.set(name, new Error(`Preview: ${name} failed`));
  return failures.get(name)!;
};

export function useQuery(ref: Any, args?: Any): Any {
  useSyncExternalStore(subscribe, snapshot);
  if (args === 'skip') return undefined;
  const name = getFunctionName(ref);
  if (failing.has(name)) throw new Error(`Preview: ${name} failed`);
  return stableAnswer(name, args ?? {});
}

const NO_RESULTS: Any[] = [];

export function usePaginatedQuery(ref: Any, args: Any): Any {
  useSyncExternalStore(subscribe, snapshot);
  const results = args === 'skip' ? NO_RESULTS : (stableAnswer(getFunctionName(ref), args)?.page ?? NO_RESULTS);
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
  onAnswer: () => () => {},
  retryFailed: () => {
    failing.clear();
    failures.clear();
    window.dispatchEvent(new Event('atlas-preview-update'));
  },
  // The preview talks to no home: same-origin, as the hosted app is (BoardPage reads this for picture links).
  transport: { remote: false, origin: '' },
  // The real client's live reads (src/backend/client.ts), which useOptionalQuery and useIssueKeys call directly.
  subscribe: (_name: string, _args: Any, onChange: () => void) => subscribe(onChange),
  current: (name: string, args: Any) =>
    failing.has(name)
      ? { value: undefined, error: failure(name), loaded: true }
      : { value: stableAnswer(name, args ?? {}), error: null, loaded: true },
  watchQuery: (ref: Any, args: Any) => ({
    localQueryResult: () => answer(getFunctionName(ref), args),
    onUpdate: () => () => {},
  }),
};
export const useConvex = () => previewClient;
export const useAction = useMutation;
/** The sample data always answers, so the not-answering bar never shows. */
export const useHomeAnswering = () => ({ answering: true, retryingAt: null, retry: () => {} });
