import { useQuery } from 'convex/react';
import { Link, Outlet } from 'react-router';
import { api } from '../../shared/api';
import { Button } from '@/components/ui/button';
import { CLOUD_DASHBOARD } from '@/homes/cloud';
import { useHomesContext } from '@/homes/context';
import { FrontNote } from '@/shell/Front';
import { Loading } from '@/shell/Loading';
import { useGoTo } from '@/spaces/go';

/** A provisioned core serves one workspace. Check before mounting Join, as a code in the URL submits itself. */
export function WorkspaceEntry({ joining = false }: { joining?: boolean }) {
  const cloudHome = useHomesContext()?.home.hostType === 'cloud';
  const mine = useQuery(api.workspaces.mine);
  const first = mine?.[0];
  const workspace = useQuery(api.workspaces.get, first && !cloudHome ? { workspaceId: first._id } : 'skip');
  const goTo = useGoTo();
  if (!mine || (first && !cloudHome && workspace === undefined)) return <Loading />;
  if (!cloudHome && !workspace?.cloudPlan) return <Outlet />;

  return (
    <FrontNote
      title={joining ? 'Join a KRNL Cloud workspace' : 'Create a workspace'}
      action={
        <Button onClick={() => goTo(CLOUD_DASHBOARD)}>
          Open KRNL Cloud
        </Button>
      }
      more={first && <div className="front-more"><Link to={`/w/${first._id}/today`}>Back to {first.name}</Link></div>}
    >
      {joining
        ? 'KRNL Cloud invites people by email. Open the link in your invitation.'
        : 'Create your next workspace on the KRNL Cloud dashboard.'}
    </FrontNote>
  );
}
