import { useMemo } from 'react';
import { useConvex } from 'convex/react';
import { useRunAvailability } from '@/agents/useRunAvailability';
import { useOptionalQuery } from '@/appPages/useOptionalQuery';
import { useKept } from '@/lib/kept';
import { useWorkspace } from '@/shell/workspace';
import { api, type Id } from '../../shared/api';
import { skippedAgents } from './confirmAgents';
import type { Item } from './feedItems';
import type { SendTo } from './send';
import { answersKey, changeThread, covers, reaches, threadIn, type Answer } from './threadAnswers';

export type ThreadAnswers = {
  /** Undefined while it loads: the box keeps the line's place. */
  who: Answer | undefined;
  /** The writer made their replies here notes for people. */
  off: boolean;
  set: (off: boolean) => void;
  /** Whether they have said yes to this AI in this thread, for what it may do now. */
  agreed: (agentId: string) => boolean;
  /** They said yes to it here before, and it reaches further now. */
  further: (agentId: string) => boolean;
  agree: (agentIds: readonly string[]) => void;
};

/** Keeps a person's yes to an AI in a thread, at the reach it has now. One they are never asked about needs none. */
export function useAgree() {
  const w = useWorkspace();
  const key = answersKey(useConvex().homeId, w.me._id);
  const availability = useRunAvailability();
  return (rootId: string, agentIds: readonly string[]) => {
    const skipped = skippedAgents();
    const now = (availability ?? []).filter((a) => agentIds.includes(a.agentId) && a.level && !skipped.has(a.agentId));
    if (now.length) changeThread(key, rootId, { yes: Object.fromEntries(now.map((a) => [a.agentId, { device: a.device, level: a.level }])) });
  };
}

/** Whether an AI has spoken in what is here of a thread. */
export const aiSpoke = (items: readonly Item[] | undefined) =>
  !!items?.some((x) => x.author.kind === 'agent' && x.message.kind !== 'system' && x.message.deletedAt === undefined);

/** Where a reply that names nobody goes. */
export function plainReply(answers: ThreadAnswers | undefined): SendTo {
  if (!answers) return {};
  if (!answers.who || answers.off || !reaches(answers.who)) return { peopleOnly: answers.off };
  const { agentId: id, name, state } = answers.who;
  return { answerBy: id, starts: state === 'ready' ? [{ id, name, kind: 'agent' }] : [] };
}

/** Who a plain reply in a thread goes to, once an AI has spoken there. Nothing on a core that cannot say: a plain reply
 *  starts nothing there. */
export function useThreadAnswers(rootId: Id<'messages'> | undefined, spoke: boolean): ThreadAnswers | undefined {
  const w = useWorkspace();
  const key = answersKey(useConvex().homeId, w.me._id);
  const raw = useKept(key);
  const kept = useMemo(() => (rootId ? threadIn(raw, rootId) : undefined), [raw, rootId]);
  const availability = useRunAvailability();
  const agree = useAgree();
  const asked = useOptionalQuery(api.messages.answers, spoke && rootId ? { rootId } : 'skip');
  if (!spoke || !rootId || asked.status === 'missing' || asked.status === 'error' || (asked.status === 'ok' && !asked.value)) return undefined;
  const agreed = (id: string) => covers(kept?.yes?.[id], availability?.find((a) => a.agentId === id));
  return {
    who: asked.status === 'ok' ? (asked.value ?? undefined) : undefined,
    off: !!kept?.off,
    set: (off) => changeThread(key, rootId, { off: off || undefined }),
    agreed,
    further: (id) => !!kept?.yes?.[id] && !agreed(id),
    agree: (ids) => agree(rootId, ids),
  };
}
