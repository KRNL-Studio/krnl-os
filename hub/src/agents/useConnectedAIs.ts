import { useQuery } from 'convex/react';
import { api, type Id } from '../../shared/api';
import { useCan, useWorkspace } from '@/shell/workspace';
import { agentState, type Availability, type Member } from './model';
import { useQuotaClock, useRunAvailability } from './useRunAvailability';

export function connectedAIs(members: Member[], availability: Availability, now: number) {
  return members
    .filter((m) => {
      if (m.member.kind !== 'agent') return false;
      const state = agentState(m, now);
      const run = availability.find((a) => a.agentId === m.member._id);
      return state.online && state.summonable && run?.runner && (run.access.allowed || run.access.canRequest);
    })
    .map((m) => m.member._id);
}

export function useConnectedAIs(editable: boolean, projectId?: Id<'projects'>) {
  const w = useWorkspace();
  const active = useCan('agents', 'edit', projectId) && editable;
  const members = useQuery(api.members.list, active ? { workspaceId: w.workspace._id } : 'skip');
  const availability = useRunAvailability(active);
  const minute = useQuotaClock(active);
  return active ? connectedAIs(members ?? [], availability ?? [], minute * 60_000) : [];
}
