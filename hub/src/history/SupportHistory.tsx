import { useQuery } from 'convex/react';
import { Link } from 'react-router';
import { api } from '../../shared/api';
import { ListSkeleton } from '@/components/ui/skeleton';
import { Button } from '@/components/ui/button';
import { PageBody, PageHeading } from '@/shell/PageBody';
import { useWorkspace, isCloudGuest } from '@/shell/workspace';

function useVisits() {
  const w = useWorkspace();
  const workspaceId = w.workspace._id;
  const show = !!w.cloudPlan && !isCloudGuest(w);
  const data = useQuery(api.support.status, show ? { workspaceId } : 'skip');
  return { workspaceId, waiting: show && !data, visits: data?.visits.filter((v) => v.changes.length) ?? [] };
}

export function SupportHistoryLink() {
  const { workspaceId, visits } = useVisits();
  if (!visits.length) return null;
  return (
    <Button variant="ghost" render={<Link to={`/w/${workspaceId}/history/support`} />}>
      KRNL Studio support
    </Button>
  );
}

export function SupportHistory({ visit }: { visit: string | null }) {
  const { workspaceId, waiting, visits } = useVisits();
  const rows = visit ? visits.filter((v) => v.id === visit) : visits;
  return (
    <PageBody width="read">
      <PageHeading title="History" />
      {waiting ? (
        <ListSkeleton rows={2} />
      ) : !rows.length ? (
        <p>This visit is unavailable</p>
      ) : (
        <>
          <h2 className="type-section">KRNL Studio support</h2>
          {rows.map((row) => (
            <section key={row.id}>
              <h3 className="mt-4 whitespace-pre-wrap wrap-anywhere">{row.reason}</h3>
              <ol className="my-4">
                {row.changes.map((change, i) => (
                  <li key={i} className="border-b py-3">
                    <p>
                      Changed {change.kind}{' '}
                      {change.renamed ? (change.description ? 'title and description' : 'title') : 'description'}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {new Date(change.when).toLocaleString()}
                      {change.id && change.projectId && (
                        <Button
                          variant="link"
                          render={<Link to={`/w/${workspaceId}/p/${change.projectId}/${change.kind}s/${change.id}`} />}
                        >
                          {change.title}
                        </Button>
                      )}
                    </p>
                  </li>
                ))}
              </ol>
            </section>
          ))}
          <Button variant="secondary" render={<Link to={`/w/${workspaceId}/settings/people`} />}>
            Back to visits
          </Button>
        </>
      )}
    </PageBody>
  );
}
