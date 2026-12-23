import { useMemo } from 'react';
import { useQuery } from 'convex/react';
import { api } from '../../shared/api';
import { useWorkspace } from '@/shell/workspace';
import { useAway } from '@/spaces/context';
import { isFormCandidate } from '@/lib/members';
import type { Candidate } from './mentionPicker';

/** Everyone who can be @mentioned or assigned in this workspace: not a database form's identity. Nobody from another space's server,
 *  which does not say who is there. */
export function useMentionables(): Candidate[] {
  const w = useWorkspace();
  const rows = useQuery(api.members.mentionable, useAway() ? 'skip' : { workspaceId: w.workspace._id });
  return useMemo(() => (rows ?? []).filter((c) => !isFormCandidate(c)), [rows]);
}
