import { useEffect, useState } from 'react';
import { usePaginatedQuery, useQuery } from 'convex/react';
import { Link, useParams, useSearchParams } from 'react-router';
import { format } from 'date-fns';
import { ExternalLink, GitBranch } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Markdown } from '@/chat/Markdown';
import { StatusIcon } from '@/issues/meta';
import { Empty, PageHeader } from '@/shell/PageHeader';
import { cn } from '@/lib/utils';
import { homeCrumb } from '@/shell/crumbs';
import { isAdmin, useProject, useWorkspace } from '@/shell/workspace';
import { GitHubDialog } from './GitHubDialog';
import { Card } from '@/components/ui/card';

const RETURNED: Record<string, () => void> = {
  'connected': () => toast.success('GitHub is connected. Pick the repositories for this project.'),
  'not-yours': () => toast.error('GitHub says that installation is not yours, so it was not connected.'),
  'taken': () => toast.error('That GitHub account is already connected to another workspace.'),
  'failed': () => toast.error('Connecting GitHub did not work. Try again.'),
};

/** A project's changelog: its connected repositories' releases, each with the issues it finished. */
export function ChangelogPage() {
  const { projectId } = useParams();
  const w = useWorkspace();
  const { project } = useProject(projectId)!;
  const github = useQuery(api.github.forProject, { projectId: project._id });
  const entries = usePaginatedQuery(api.github.changelog, { projectId: project._id }, { initialNumItems: 20 });
  const [params, setParams] = useSearchParams();
  // Back from GitHub's install page, or sent here from project settings: open on the repositories.
  const [manage, setManage] = useState(() => ['connected', 'manage', 'interrupted'].includes(params.get('github') ?? ''));
  const base = `/w/${w.workspace._id}/p/${project._id}`;

  // Say how connecting went, once, and tidy the address.
  const returned = params.get('github');
  useEffect(() => {
    if (!returned) return;
    RETURNED[returned]?.();
    setParams(
      (p) => {
        p.delete('github');
        return p;
      },
      { replace: true },
    );
  }, [returned, setParams]);

  const canManage = isAdmin(w);
  const repos = github?.repos ?? [];
  return (
    <>
      <PageHeader trail={[homeCrumb(w, project._id), { label: 'Changelog' }]}>
        {canManage && (
          <Button variant="outline" size="sm" aria-haspopup="dialog" onClick={() => setManage(true)}>
            <GitBranch /> GitHub
          </Button>
        )}
      </PageHeader>
      {/* With nothing to list, the empty state sits where every top-level empty state does, under the header. */}
      <div className={cn('mx-auto w-full max-w-3xl px-4 sm:px-6', !repos.length && !entries.results.length ? 'pb-6' : 'py-6')}>
        {repos.length > 0 && (
          <p className="mb-6 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            <span>Releases from</span>
            {repos.map((r) => (
              <a
                key={r._id}
                href={`https://github.com/${r.fullName}/releases`}
                target="_blank"
                rel="noreferrer"
                className="font-medium text-foreground hover:underline"
              >
                {r.fullName}
              </a>
            ))}
          </p>
        )}
        {entries.results.length === 0 ? (
          entries.isLoading || github === undefined ? (
            <p className="py-10 text-center text-sm text-muted-foreground">Loading…</p>
          ) : (
            <Empty
              title={repos.length ? 'No releases yet' : 'No repository connected'}
              action={canManage && !repos.length && { label: <><GitBranch /> Connect GitHub</>, main: true, 'aria-haspopup': 'dialog', onClick: () => setManage(true) }}
            >
              {repos.length
                ? 'Publish a release on GitHub and it shows up here, with the issues it finished.'
                : canManage
                  ? 'Connect a repository and its releases show up here, with the issues each one finished.'
                  : 'An owner or admin can connect a GitHub repository. Its releases then show up here.'}
            </Empty>
          )
        ) : (
          <ol className="space-y-8">
            {entries.results.map((e) => (
              <li key={e._id} className="animate-rise">
                <article aria-labelledby={`release-${e._id}`}>
                  <header className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                    <h2 id={`release-${e._id}`} className="text-lg font-semibold">
                      {e.name}
                    </h2>
                    {e.name !== e.tag && <span className="font-mono text-xs text-muted-foreground">{e.tag}</span>}
                    {e.prerelease && (
                      <Badge variant="outline" className="h-4 px-1 text-2xs">
                        pre-release
                      </Badge>
                    )}
                    <time className="text-xs text-muted-foreground" dateTime={new Date(e.publishedAt).toISOString()}>
                      {format(e.publishedAt, 'd MMM yyyy')}
                    </time>
                    {repos.length > 1 && <span className="text-xs text-muted-foreground">{e.repo}</span>}
                    <a
                      href={e.url}
                      target="_blank"
                      rel="noreferrer"
                      className="ml-auto inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
                    >
                      On GitHub <ExternalLink className="size-3" aria-hidden />
                    </a>
                  </header>
                  {e.issues.length > 0 && (
                    <ul className="mt-3 space-y-1" aria-label="Issues in this release">
                      {e.issues.map((i) => (
                        <li key={i._id} className="flex min-w-0 items-center gap-2 text-sm">
                          <StatusIcon status={i.status} />
                          <Link to={`${base}/issues/${i._id}`} className="flex min-w-0 gap-2 hover:underline">
                            <span className="shrink-0 font-mono text-xs leading-5 text-muted-foreground">{i.key}</span>
                            <span className="truncate">{i.title}</span>
                          </Link>
                        </li>
                      ))}
                    </ul>
                  )}
                  {e.notes.trim() && (
                    <Card variant="padded" className="mt-3">
                      {/* The notes' own headings are body size and semibold, a step below the release's name. */}
                      <Markdown
                        body={e.notes}
                        className="text-sm [&_h1]:text-[1em]! [&_h2]:text-[1em]! [&_h3]:text-[1em]!"
                      />
                    </Card>
                  )}
                </article>
              </li>
            ))}
            {entries.status === 'CanLoadMore' && (
              <li>
                <Button variant="ghost" size="sm" onClick={() => entries.loadMore(20)}>
                  Older releases
                </Button>
              </li>
            )}
          </ol>
        )}
      </div>
      {canManage && (
        <GitHubDialog projectId={project._id} projectName={project.name} open={manage} onOpenChange={setManage} />
      )}
    </>
  );
}
