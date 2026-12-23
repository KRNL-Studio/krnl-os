import { useQuery } from 'convex/react';
import { api } from '../../shared/api';
import { aiName } from '@/lib/aiName';
import { useWorkspace } from '@/shell/workspace';
import { useCloudAis } from '@/spaces/ais';
import { fromCloud, worksIn } from './connections';

const LATEST = { paginationOpts: { numItems: 50, cursor: null } };

/** One of the person's own AIs that has really signed in to this workspace, by name. Null with none, undefined until it is known. */
export function useMyAi(): string | null | undefined {
  const { workspace, me, cloudPlan } = useWorkspace();
  const guest = me.role === 'guest';
  const grants = useQuery(api.mcpOAuth.list, LATEST);
  const { ais } = useCloudAis(!!cloudPlan);
  const members = useQuery(api.members.list, guest ? 'skip' : { workspaceId: workspace._id });
  if (!grants || ais === undefined || (!guest && !members)) return;
  const all = [...(ais ? fromCloud(ais, workspace._id) : []), ...grants.page];
  const signedIn = all.find((g) => worksIn(g, workspace._id));
  const agent = members?.find(
    ({ member }) => member.kind === 'agent' && !member.archivedAt && member.agent?.createdBy === me._id,
  )?.member;
  const ai = signedIn ?? agent;
  return ai ? aiName(ai.name) : null;
}
