import { useMutation, useQuery } from 'convex/react';
import { Link, useNavigate, useParams } from 'react-router';
import { formatDistanceToNowStrict } from 'date-fns';
import { FileText, Plus } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Empty, PageHeader } from '@/shell/PageHeader';
import { useProject, useWorkspace } from '@/shell/workspace';
import { errorText } from '@/lib/errors';

export function DocsPage() {
  const { projectId } = useParams();
  const w = useWorkspace();
  const entry = useProject(projectId)!;
  const data = useQuery(api.docs.list, { workspaceId: w.workspace._id, projectId: projectId as Id<'projects'> });
  const create = useMutation(api.docs.create);
  const navigate = useNavigate();
  const base = `/w/${w.workspace._id}/p/${projectId}/docs`;

  const newDoc = async () => {
    try {
      const id = await create({ workspaceId: w.workspace._id, projectId: projectId as Id<'projects'> });
      navigate(`${base}/${id}?new=1`);
    } catch (e) {
      toast.error(errorText(e));
    }
  };

  return (
    <>
      <PageHeader
        crumbs={<span className="flex items-center gap-1.5"><span className="size-2.5 rounded-sm" style={{ background: entry.project.color }} aria-hidden />{entry.project.name}</span>}
        title="Docs"
      >
        {data?.canEdit && (
          <Button size="sm" onClick={() => void newDoc()}>
            <Plus /> New doc
          </Button>
        )}
      </PageHeader>
      <div className="mx-auto w-full max-w-4xl px-3 py-4">
        {data === undefined ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : data === null ? (
          <Empty title="You cannot see docs here" />
        ) : !data.docs.length ? (
          <Empty title="No docs yet" action={data.canEdit && <Button onClick={() => void newDoc()}><Plus /> Write the first one</Button>}>
            Specs, briefs, scripts, meeting notes. Everyone here — and your agents — can read and edit them together.
          </Empty>
        ) : (
          <ul className="divide-y rounded-lg border">
            {data.docs.map((d) => (
              <li key={d._id}>
                <Link to={`${base}/${d._id}`} className="flex items-start gap-3 px-4 py-3 hover:bg-muted/50">
                  <span className="mt-0.5 text-lg leading-none" aria-hidden>{d.icon ?? <FileText className="size-5 text-muted-foreground" />}</span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium">{d.title}</span>
                    {d.excerpt && <span className="mt-0.5 line-clamp-1 block text-sm text-muted-foreground">{d.excerpt}</span>}
                  </span>
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {d.updatedBy.name} · {formatDistanceToNowStrict(d.updatedAt, { addSuffix: true })}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </div>
    </>
  );
}
