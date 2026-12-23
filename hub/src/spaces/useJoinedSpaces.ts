import { useMemo, useSyncExternalStore } from 'react';
import { useConvex } from 'convex/react';
import { getFunctionName, type FunctionReturnType } from 'convex/server';
import { api } from '../../shared/api';
import { THAT_SPACE, type CloudSpace } from '../../shared/spaces';
import { useOptionalQuery } from '@/appPages/useOptionalQuery';
import { badgeCounts } from '@/lib/opens';
import type { WorkspaceData } from '@/shell/workspace';
import { ASKED, cloudSpaces } from './cloud';
import type { OtherSpace, Spaces } from './context';
import { useReads, type Answer } from './reads';
import { inOrder } from './words';

const NONE: readonly CloudSpace[] = [];
const PLAIN = { list: () => NONE, subscribe: () => () => {}, closely: () => () => {} };
type Listed = Omit<OtherSpace, 'data' | 'counts'>;
type Counts = OtherSpace['counts'];

/** What a query has answered. Once it has, a later failure keeps it on the page. */
const valueOf = <T>(answer?: Answer) => (answer?.loaded && !answer.error ? (answer.value as T | null) : null) ?? undefined;

/**
 * The person's other spaces, with what each says of itself. On KRNL Cloud the control plane lists them, each on a server of its own.
 * Anywhere else they are the other workspaces of the open server.
 */
export function useJoinedSpaces({ workspace, cloudPlan }: WorkspaceData): Spaces {
  const open = useConvex();
  const cloud = cloudPlan ? cloudSpaces(open) : null;
  const store = cloud ?? PLAIN;
  const away = useSyncExternalStore(store.subscribe, store.list);
  const mine = useOptionalQuery(api.spaces.list, cloud ? 'skip' : {});
  const here = mine.status === 'ok' ? mine.value : undefined;

  const kind = cloud ? away.find((s) => s.here)?.kind : here?.find((s) => s.id === workspace._id)?.kind;

  const listed = useMemo((): Listed[] => {
    const found = cloud
      ? away.flatMap((s): Listed[] => {
          const { id, name, kind, role, state, count, address } = s;
          return s.here || state === 'gone' ? [] : [{ id, name, kind, role, state, count, address, client: cloud.client(s) }];
        })
      : (here ?? [])
          .filter((s) => s.id !== workspace._id)
          .map(({ id, name, kind, role, state }): Listed => ({ id, name, kind, role, state, count: null, client: open }));
    return found.sort(inOrder);
  }, [cloud, away, here, workspace._id, open]);

  const ids = (s: Listed) => ({ workspaceId: s.address ? THAT_SPACE : s.id });
  const asked = listed.filter((s) => ASKED.has(s.state));
  const answers = useReads(
    asked.flatMap((s) => [
      { client: s.client, name: getFunctionName(api.workspaces.get), args: ids(s) },
      { client: s.client, name: getFunctionName(badgeCounts), args: ids(s) },
    ]),
  );
  const others = useMemo(
    () =>
      listed.map((s): OtherSpace => {
        const at = asked.indexOf(s) * 2;
        if (at < 0) return s;
        // One that will not say what it is cannot be shown, whatever the list says of it.
        if (answers[at]?.error || answers[at]?.value === null) return { ...s, state: 'slow' };
        const data = valueOf<NonNullable<FunctionReturnType<typeof api.workspaces.get>>>(answers[at]);
        return { ...s, name: data?.workspace.name ?? s.name, data, counts: valueOf<NonNullable<Counts>>(answers[at + 1]) };
      }),
    // `asked` is a part of `listed`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [listed, answers],
  );
  const { closely } = store;
  return useMemo(() => ({ others, kind, closely }), [others, kind, closely]);
}
