/* A core in memory for tests that draw a page: `convex/react`'s hooks over a map of answers. A write shows its optimistic change at
   once, then either `handle` answers it or, with `fail` set, it is refused and the change is taken back. */
import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { getFunctionName, type FunctionReference } from 'convex/server';

type Args = Record<string, unknown>;
type Ref = FunctionReference<'query' | 'mutation' | 'action'>;

export const core = {
  answers: {} as Record<string, unknown>,
  calls: [] as { name: string; args: Args }[],
  /** What a write does to the answers, by name. */
  handle: {} as Record<string, (args: Args) => unknown>,
  fail: undefined as string | undefined,
  /** Holds every write until it is called. */
  hold: undefined as Promise<void> | undefined,
  /** Answers changed, by a write or by somebody else. */
  set(name: string, value: unknown) {
    core.answers[name] = value;
    for (const tell of listeners) tell();
  },
  made: (name: string) => core.calls.filter((c) => c.name === name).map((c) => c.args),
  reset() {
    Object.assign(core, { answers: {}, calls: [], handle: {}, fail: undefined, hold: undefined });
  },
};
const listeners = new Set<() => void>();
const on = (tell: () => void) => (listeners.add(tell), () => void listeners.delete(tell));

type Update = (store: { getQuery: (ref: Ref, args: Args) => unknown; setQuery: (ref: Ref, args: Args, value: unknown) => void }, args: Args) => void;
async function write(name: string, args: Args, update?: Update) {
  core.calls.push({ name, args });
  const before = { ...core.answers };
  update?.({ getQuery: (ref) => core.answers[getFunctionName(ref)], setQuery: (ref, _, value) => core.set(getFunctionName(ref), value) }, args);
  await core.hold;
  if (core.fail) {
    for (const key of Object.keys(before)) if (core.answers[key] !== before[key]) core.set(key, before[key]);
    throw new Error(core.fail);
  }
  return core.handle[name]?.(args) ?? null;
}
const useWrite = (ref: Ref) => {
  const name = getFunctionName(ref);
  return useMemo(
    () => Object.assign((args: Args) => write(name, args), { withOptimisticUpdate: (update: Update) => (args: Args) => write(name, args, update) }),
    [name],
  );
};

export const fakeReact = {
  useQuery: (ref: Ref, args: Args | 'skip') =>
    useSyncExternalStore(
      on,
      useCallback(() => (args === 'skip' ? undefined : core.answers[getFunctionName(ref)]), [ref, args]),
    ),
  usePaginatedQuery: (ref: Ref) => {
    const found = useSyncExternalStore(on, () => core.answers[getFunctionName(ref)]) as { page: unknown[]; isDone: boolean } | undefined;
    return { results: found?.page ?? [], status: !found ? 'LoadingFirstPage' : found.isDone ? 'Exhausted' : 'CanLoadMore', loadMore: (n: number) => core.calls.push({ name: 'more', args: { n } }) };
  },
  useConvex: () => ({ query: (ref: Ref) => Promise.resolve(core.answers[getFunctionName(ref)]) }),
  useMutation: useWrite,
  useAction: useWrite,
};
