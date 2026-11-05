import { useQuery } from 'convex/react';
import { Link } from 'react-router';
import { api } from '../../convex/_generated/api';
import { Empty, PageHeader } from '@/shell/PageHeader';
import { useWorkspace } from '@/shell/workspace';
import { DueLabel, PriorityIcon, StatusIcon, STATUSES } from './meta';
import { cardVariants } from '@/components/ui/card';

export function MyIssues() {
  const w = useWorkspace();
  const rows = useQuery(api.issues.mine, { workspaceId: w.workspace._id });
  const sorted = (rows ?? []).slice().sort(
    (a, b) =>
      STATUSES.indexOf(b.issue.status) - STATUSES.indexOf(a.issue.status) ||
      (a.issue.dueDate ?? '9999').localeCompare(b.issue.dueDate ?? '9999') ||
      (a.issue.priority || 9) - (b.issue.priority || 9),
  );
  return (
    <>
      <PageHeader title="My issues" />
      <div className="mx-auto w-full max-w-4xl px-3 py-4">
        {rows && !rows.length ? (
          <Empty title="Nothing assigned to you">Issues you own, in every project, show up here.</Empty>
        ) : (
          <ul className={cardVariants({ variant: 'list', className: 'animate-rise' })}>
            {sorted.map((r) => (
              <li key={r.issue._id}>
                <Link to={`/w/${w.workspace._id}/p/${r.project._id}/issues/${r.issue._id}`} className="my-issue-row flex h-11 items-center gap-2 px-3 text-base hover:bg-muted/50">
                  <PriorityIcon className="my-issue-priority" priority={r.issue.priority} />
                  <StatusIcon className="my-issue-status" status={r.issue.status} />
                  <span className="my-issue-key w-16 shrink-0 text-xs text-muted-foreground tabular-nums">{r.key}</span>
                  <span className="issue-title min-w-0 flex-1 truncate">{r.issue.title}</span>
                  {r.issue.dueDate && <span className="my-issue-due"><DueLabel date={r.issue.dueDate} /></span>}
                  <span className="hidden items-center gap-1.5 text-xs text-muted-foreground sm:flex">
                    <span className="size-2 rounded-sm" style={{ background: r.project.color }} aria-hidden />
                    {r.project.name}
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
