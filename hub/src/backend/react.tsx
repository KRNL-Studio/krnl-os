/* eslint-disable react-refresh/only-export-components */
// `convex/react`, implemented on Atlas's own backend (see ./client.ts). vite.config.ts
// aliases the `convex/react` import here, so the app and the libraries written for
// Convex (prosemirror-sync's editor binding) keep their imports.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { convexToJson, type Value } from 'convex/values';
import { ConvexReactClient, nameOf, type LocalStore } from './client';
import { setErrorReportAuth } from '../lib/reportError';
// Convex's own signatures, so every call site keeps its argument and result types.
import type * as Convex from '../../node_modules/convex/dist/esm-types/react/index';

export { ConvexReactClient };
export type OptimisticLocalStore = LocalStore;

type AuthState = { isLoading: boolean; isAuthenticated: boolean };
const ClientContext = createContext<ConvexReactClient | null>(null);
const AuthContext = createContext<AuthState>({ isLoading: true, isAuthenticated: false });

export function useConvex(): ConvexReactClient {
  const c = useContext(ClientContext);
  if (!c) throw new Error('useConvex must be used inside ConvexProvider');
  return c;
}

export function useConvexAuth(): AuthState {
  return useContext(AuthContext);
}

export function ConvexProvider({ client, children }: { client: ConvexReactClient; children: ReactNode }) {
  return <ClientContext.Provider value={client}>{children}</ClientContext.Provider>;
}

type UseAuth = () => {
  isLoading: boolean;
  isAuthenticated: boolean;
  fetchAccessToken: (args: { forceRefreshToken: boolean }) => Promise<string | null | undefined>;
  /** The server refused the sign-in even with a token fetched afresh: the sign-in should end, and the page ask for
   *  a new one. Without it, the calls refused fail with an error. */
  signedOut?: () => void;
};

export function ConvexProviderWithAuth({ client, useAuth, children }: { client: ConvexReactClient; useAuth: UseAuth; children: ReactNode }) {
  const { isLoading, isAuthenticated, fetchAccessToken, signedOut } = useAuth();
  const [confirmed, setConfirmed] = useState<boolean | null>(null);
  useEffect(() => {
    if (isLoading) return;
    if (isAuthenticated) {
      setConfirmed(null);
      client.setAuth(
        fetchAccessToken,
        (ok) => setConfirmed(ok),
        signedOut &&
          (() => {
            setConfirmed(false);
            signedOut();
          }),
      );
      setErrorReportAuth(() => fetchAccessToken({ forceRefreshToken: false }));
    } else {
      client.clearAuth();
      setErrorReportAuth(null);
      setConfirmed(false);
    }
  }, [client, isLoading, isAuthenticated, fetchAccessToken, signedOut]);
  const auth = useMemo<AuthState>(
    () => ({ isLoading: isLoading || (isAuthenticated && confirmed === null), isAuthenticated: isAuthenticated && confirmed === true }),
    [isLoading, isAuthenticated, confirmed],
  );
  return (
    <ClientContext.Provider value={client}>
      <AuthContext.Provider value={auth}>{children}</AuthContext.Provider>
    </ClientContext.Provider>
  );
}

const argsKey = (args: any) => (args === 'skip' ? 'skip' : JSON.stringify(convexToJson((args ?? {}) as Value)));

function useQueryImpl(ref: any, ...rest: any[]): any {
  const client = useConvex();
  const args = rest[0] ?? {};
  const name = nameOf(ref);
  const key = argsKey(args);
  // Stable args object for this key, so subscriptions do not churn on re-render.
  const stable = useMemo(() => (key === 'skip' ? 'skip' : args), [key]); // eslint-disable-line react-hooks/exhaustive-deps
  const subscribe = useCallback((cb: () => void) => (stable === 'skip' ? () => {} : client.subscribe(name, stable, cb)), [client, name, stable]);
  const snapshot = useRef<{ value: any; error: Error | null; loaded: boolean } | null>(null);
  const get = useCallback(() => {
    if (stable === 'skip') return undefined;
    const c = client.current(name, stable);
    const prev = snapshot.current;
    if (!prev || prev.value !== c.value || prev.error !== c.error || prev.loaded !== c.loaded) snapshot.current = c;
    return snapshot.current;
  }, [client, name, stable]);
  const state = useSyncExternalStore(subscribe, get, get);
  if (!state) return undefined;
  if (state.error) throw state.error;
  return state.loaded ? state.value : undefined;
}

/** An optimistic update. It may return a function that is given the server's answer before the optimistic value goes
 *  (src/backend/client.ts). */
type Optimistic = (store: LocalStore, args: any) => void | ((value: any) => void);
type MutationFn = ((args?: any) => Promise<any>) & { withOptimisticUpdate: (fn: Optimistic) => MutationFn };

function mutationFn(client: ConvexReactClient, ref: any, optimistic?: Optimistic): MutationFn {
  const fn = ((args?: any) => client.mutation(ref, args, optimistic ? { optimisticUpdate: optimistic } : undefined)) as MutationFn;
  const updates = new WeakMap<Optimistic, MutationFn>();
  fn.withOptimisticUpdate = (update) => {
    let bound = updates.get(update);
    if (!bound) {
      bound = mutationFn(client, ref, update);
      updates.set(update, bound);
    }
    return bound;
  };
  return fn;
}

function useMutationImpl(ref: any): MutationFn {
  const client = useConvex();
  const name = nameOf(ref);
  return useMemo(() => mutationFn(client, name), [client, name]);
}

function useActionImpl(ref: any): (args?: any) => Promise<any> {
  const client = useConvex();
  const name = nameOf(ref);
  return useCallback((args?: any) => client.action(name, args), [client, name]);
}

type Page = { cursor: string | null; numItems: number; endCursor?: string };
type PageResult = { page: any[]; isDone: boolean; continueCursor: string };

/** Pages of a paginated query, each kept live. Once another page follows a page, its end is pinned. */
function usePaginatedQueryImpl(ref: any, args: any, options: { initialNumItems: number }) {
  const client = useConvex();
  const name = nameOf(ref);
  const key = argsKey(args);
  // The pages belong to one set of arguments. When the arguments change they start again from the first page in the
  // same render: reset in an effect, the render before it subscribed every old page's cursor with the new arguments.
  const [loaded, setLoaded] = useState<{ key: string; pages: Page[] }>(() => ({ key, pages: [{ cursor: null, numItems: options.initialNumItems }] }));
  if (loaded.key !== key) setLoaded({ key, pages: [{ cursor: null, numItems: options.initialNumItems }] });
  const pages = loaded.key === key ? loaded.pages : [{ cursor: null, numItems: options.initialNumItems }];
  const setPages = useCallback((update: (ps: Page[]) => Page[]) => setLoaded((l) => ({ key: l.key, pages: update(l.pages) })), []);
  const pageArgs = useMemo(
    () => (key === 'skip' ? [] : pages.map((p) => ({ ...args, paginationOpts: { numItems: p.numItems, cursor: p.cursor, ...(p.endCursor ? { endCursor: p.endCursor } : {}) } }))),
    [key, pages], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const subscribe = useCallback(
    (cb: () => void) => {
      const offs = pageArgs.map((a) => client.subscribe(name, a, cb));
      return () => offs.forEach((o) => o());
    },
    [client, name, pageArgs],
  );
  // A page whose arguments just changed (its end was pinned) shows its last value until the new one lands.
  const lastValues = useRef<(PageResult | undefined)[]>([]);
  const cache = useRef<{ shown: (PageResult | undefined)[]; error: Error | null } | null>(null);
  const get = useCallback(() => {
    const states = pageArgs.map((a) => client.current(name, a));
    const error = states.find((s) => s.error)?.error ?? null;
    const shown = states.map((st, i) => {
      if (st.loaded) lastValues.current[i] = st.value as PageResult;
      return st.loaded ? (st.value as PageResult) : lastValues.current[i];
    });
    lastValues.current.length = states.length;
    const prev = cache.current;
    if (prev && prev.error === error && prev.shown.length === shown.length && prev.shown.every((v, i) => v === shown[i])) return prev;
    cache.current = { shown, error };
    return cache.current;
  }, [client, name, pageArgs]);
  const snap = useSyncExternalStore(subscribe, get, get);
  if (snap.error) throw snap.error;
  const shown = snap.shown;
  const results = useMemo(() => {
    const seen = new Set<string>();
    const results: any[] = [];
    for (const p of shown) if (p) for (const item of p.page) {
      const id = item?._id ?? item?.message?._id;
      if (id && seen.has(id)) continue;
      if (id) seen.add(id);
      results.push(item);
    }
    return results;
  }, [shown]);
  const lastShown = shown[shown.length - 1];
  let status: 'LoadingFirstPage' | 'CanLoadMore' | 'LoadingMore' | 'Exhausted';
  if (key === 'skip' || !shown[0]) status = 'LoadingFirstPage';
  else if (!lastShown) status = 'LoadingMore';
  else status = lastShown.isDone ? 'Exhausted' : 'CanLoadMore';
  const loadMore = useCallback(
    (numItems: number) => {
      const lastPage = lastShown;
      if (!lastPage || lastPage.isDone) return;
      setPages((ps) => {
        const copy = ps.slice();
        copy[copy.length - 1] = { ...copy[copy.length - 1], endCursor: lastPage.continueCursor };
        return [...copy, { cursor: lastPage.continueCursor, numItems }];
      });
    },
    [lastShown, setPages],
  );
  return { results, status, isLoading: status === 'LoadingFirstPage' || status === 'LoadingMore', loadMore };
}

/** Whether the open home answers (`ConvexReactClient.isAnswering`), when it asks again after the server refused too
 *  many requests (`retryingAt`, ms since the epoch, or null), and a way to try it again at once. */
export function useHomeAnswering() {
  const client = useConvex();
  const subscribe = useCallback((cb: () => void) => client.onAnswering(cb), [client]);
  const answering = useSyncExternalStore(
    subscribe,
    () => client.isAnswering,
    () => true,
  );
  const retryingAt = useSyncExternalStore(
    subscribe,
    () => client.retryingAt,
    () => null,
  );
  const retry = useCallback(() => client.retryNow(), [client]);
  return { answering, retryingAt, retry };
}

export const useQuery = useQueryImpl as typeof Convex.useQuery;
export const useMutation = useMutationImpl as unknown as typeof Convex.useMutation;
export const useAction = useActionImpl as unknown as typeof Convex.useAction;
export const usePaginatedQuery = usePaginatedQueryImpl as unknown as typeof Convex.usePaginatedQuery;
