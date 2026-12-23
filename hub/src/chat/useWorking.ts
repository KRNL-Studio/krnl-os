import { useMemo } from 'react';
import { useQuery } from 'convex/react';
import type { FunctionReturnType } from 'convex/server';
import { isLive } from '@/agents/model';
import { useRunRequests } from '@/agents/useRunAvailability';
import { aiName } from '@/lib/aiName';
import { useWorkspace } from '@/shell/workspace';
import { api, type Id } from '../../shared/api';

export type Run = FunctionReturnType<typeof api.runs.list>[number];

/** A device that is there takes a run within a few seconds. After this long it has not. */
const TAKEN_BY_MS = 20_000;

/** What an AI that was asked is doing, `ms` after it was: only what the server knows. */
export function doing({ run, agent }: Run, ms: number): { said: string; why?: string; turns: boolean } {
  const name = aiName(agent.name);
  if (run.status === 'running') return { said: `${name} is working`, turns: true };
  if (run.waiting) return { said: name, why: aiName(run.waiting), turns: false };
  return ms < TAKEN_BY_MS ? { said: `${name} is starting`, turns: true } : { said: `${name} has not started yet`, turns: false };
}

/** Rows under the message they belong to. The same map until one of them changes. */
function byMessage<T>(rows: readonly T[], of: (row: T) => string | undefined): ReadonlyMap<string, T[]> {
  const found = new Map<string, T[]>();
  for (const row of rows) {
    const id = of(row);
    if (id) found.set(id, [...(found.get(id) ?? []), row]);
  }
  return found;
}

/** At work, as far as whoever asked can tell: once the answer is there, a run is only closing. */
const isAtWork = ({ run }: Run) => isLive(run) && !run.answeredAt;

/** AIs at work on what was asked in a channel, by the message that asked, and any at work on the channel itself. */
export function useWorking(channelId: Id<'channels'>) {
  const w = useWorkspace();
  const runs = useQuery(api.runs.list, { workspaceId: w.workspace._id });
  return useMemo(() => {
    const here = (runs ?? []).filter((r) => r.run.channelId === channelId && isAtWork(r));
    return {
      under: byMessage(here, (r) => r.run.threadId),
      loose: here.filter((r) => !r.run.threadId && r.run.status === 'running'),
    };
  }, [runs, channelId]);
}

/** Runs a message asked for that wait for someone to send them, by the message. */
export function useWaiting() {
  const requests = useRunRequests();
  return useMemo(() => byMessage(requests, (q) => q.messageId), [requests]);
}
