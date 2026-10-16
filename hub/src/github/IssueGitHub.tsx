import { useQuery } from 'convex/react';
import { formatDistanceToNowStrict } from 'date-fns';
import {
  CircleAlert,
  CircleCheck,
  CircleDashed,
  GitCommitHorizontal,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  type LucideIcon,
} from 'lucide-react';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import type { FunctionReturnType } from 'convex/server';
import { cn } from '@/lib/utils';

type Link = FunctionReturnType<typeof api.github.issueLinks>[number];

const PULL: Record<NonNullable<Link['state']>, { icon: LucideIcon; label: string; className: string }> = {
  open: { icon: GitPullRequest, label: 'Open', className: 'text-status-progress-fg' },
  draft: { icon: GitPullRequestDraft, label: 'Draft', className: 'text-muted-foreground' },
  merged: { icon: GitMerge, label: 'Merged', className: 'text-status-done-fg' },
  closed: { icon: GitPullRequestClosed, label: 'Closed', className: 'text-muted-foreground' },
};

const CHECKS = {
  pending: { icon: CircleDashed, label: 'Checks running', className: 'text-muted-foreground' },
  success: { icon: CircleCheck, label: 'Checks passed', className: 'text-status-done-fg' },
  failure: { icon: CircleAlert, label: 'Checks failed', className: 'text-destructive' },
};

const COMMITS_SHOWN = 5;

/** Pull requests, commits and the GitHub issue linked to an Atlas issue. Nothing shows when there are none. */
export function IssueGitHub({ issueId }: { issueId: Id<'issues'> }) {
  const links = useQuery(api.github.issueLinks, { issueId });
  if (!links?.length) return null;
  const pulls = links.filter((l) => l.kind === 'pull');
  const commits = links.filter((l) => l.kind === 'commit');
  const source = links.find((l) => l.kind === 'issue');
  return (
    <section aria-label="GitHub" className="mt-6 space-y-2">
      <h3 className="text-xs font-medium text-muted-foreground">GitHub</h3>
      <ul className="space-y-2">
        {pulls.map((l) => {
          const s = PULL[l.state ?? 'open'];
          const c = l.checks ? CHECKS[l.checks] : null;
          return (
            <li key={l._id} className="flex min-w-0 gap-2 text-sm">
              <s.icon className={cn('mt-0.5 size-4 shrink-0', s.className)} aria-label={s.label} role="img" />
              <div className="min-w-0">
                <a href={l.url} target="_blank" rel="noreferrer" className="line-clamp-2 hover:underline">
                  {l.title}
                </a>
                <p className="flex items-center gap-1.5 truncate text-xs text-muted-foreground">
                  <span className="truncate">
                    {l.repo}#{l.number}
                  </span>
                  {l.author && <span>· {l.author}</span>}
                  {c && <c.icon className={cn('size-3.5 shrink-0', c.className)} aria-label={c.label} role="img" />}
                </p>
              </div>
            </li>
          );
        })}
        {commits.slice(0, COMMITS_SHOWN).map((l) => (
          <li key={l._id} className="flex min-w-0 gap-2 text-sm">
            <GitCommitHorizontal
              className="mt-0.5 size-4 shrink-0 text-muted-foreground"
              aria-label="Commit"
              role="img"
            />
            <div className="min-w-0">
              <a href={l.url} target="_blank" rel="noreferrer" className="block truncate hover:underline">
                {l.title}
              </a>
              <p className="truncate text-xs text-muted-foreground">
                <span className="font-mono">{l.sha?.slice(0, 7)}</span>
                {l.author && <> · {l.author}</>} · {formatDistanceToNowStrict(l.at, { addSuffix: true })}
              </p>
            </div>
          </li>
        ))}
        {commits.length > COMMITS_SHOWN && (
          <li className="text-xs text-muted-foreground">and {commits.length - COMMITS_SHOWN} more commits</li>
        )}
        {source && (
          <li className="text-xs text-muted-foreground">
            Imported from{' '}
            <a href={source.url} target="_blank" rel="noreferrer" className="text-foreground hover:underline">
              {source.repo}#{source.number}
            </a>
          </li>
        )}
      </ul>
    </section>
  );
}
