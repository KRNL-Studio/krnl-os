import { useCallback, useRef, useState, useSyncExternalStore } from 'react';
import type { ConvexReactClient } from '../backend/client';

/** One query of one space's core. */
export type Read = { client: ConvexReactClient; name: string; args: Record<string, unknown> };
export type Answer = ReturnType<ConvexReactClient['current']>;

const same = (a: readonly Read[], b: readonly Read[]) =>
  a.length === b.length &&
  a.every((x, i) => x.client === b[i].client && x.name === b[i].name && JSON.stringify(x.args) === JSON.stringify(b[i].args));

/** Several queries, each of its own core, live. A list as long as the person has spaces cannot be one hook for each. */
export function useReads(reads: readonly Read[]): readonly Answer[] {
  const [list, setList] = useState(reads);
  const now = same(list, reads) ? list : reads;
  if (now !== list) setList(now);
  const last = useRef<readonly Answer[]>([]);
  const subscribe = useCallback(
    (changed: () => void) => {
      const stops = now.map((r) => r.client.subscribe(r.name, r.args, changed));
      return () => stops.forEach((stop) => stop());
    },
    [now],
  );
  const read = useCallback(() => {
    const next = now.map((r) => r.client.current(r.name, r.args));
    const before = last.current;
    if (
      next.length !== before.length ||
      next.some((a, i) => a.value !== before[i].value || a.error !== before[i].error || a.loaded !== before[i].loaded)
    )
      last.current = next;
    return last.current;
  }, [now]);
  return useSyncExternalStore(subscribe, read, read);
}
