import { useEffect, useState } from 'react';
import { usePaginatedQuery, useQuery } from 'convex/react';
import type { FunctionReturnType } from 'convex/server';
import { Link, useParams, useSearchParams } from 'react-router';
import { format } from 'date-fns';
import { ArrowUpRight, GitBranch, ScrollText } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Empty } from '@/components/ui/empty';
import { List, ListGroup, ListRow } from '@/components/ui/list-row';
import { ListSkeleton } from '@/components/ui/skeleton';
import { Hint } from '@/components/Hint';
import { StatusGlyph, type StatusKind } from '@/components/StatusGlyph';
import { Markdown } from '@/chat/Markdown';
import { useIsMobile } from '@/hooks/use-mobile';
import { PageBody, PageHeader } from '@/shell/PageHeader';
import { useSkeletonDelay } from '@/shell/QueryState';
import { homeCrumb } from '@/shell/crumbs';
import { isAdmin, useProject, useWorkspace } from '@/shell/workspace';
import { GitHubDialog } from './GitHubDialog';
import { byWeek } from './changelog';

type Entry = FunctionReturnType<typeof api.github.changelog>['page'][number];

const RETURNED: Record<string, () => void> = {
  'connected': () => toast.success('GitHub is connected. Pick the repositories for this project.'),
  'not-yours': () => toast.error('GitHub says that installation is not yours, so it was not connected.'),
  'taken': () => toast.error('That GitHub account is already connected to another workspace.'),
  'failed': () => toast.error('Connecting GitHub did not work. Try again.'),
};

/**
 * A project's changelog (spec 7, Releases and changelog): its connected repositories' releases in week groups, one
 * 36 px row each with the tag, the name, how many issues it finished and the date. A row opens the release: its notes
 * and its issues. Before a repository is connected the page is one line and "Set up changelog".
 */
export function ChangelogPage() {
  const { projectId } = useParams();
  const w = useWorkspace();
  const mobile = useIsMobile();
  const { project } = useProject(projectId)!;
  const github = useQuery(api.github.forProject, { projectId: project._id });
  const entries = usePaginatedQuery(api.github.changelog, { projectId: project._id }, { initialNumItems: 20 });
  const [params, setParams] = useSearchParams();
  // Back from GitHub's install page, or sent here from project settings: open on the repositories.
  const [manage, setManage] = useState(() => ['connected', 'manage'].includes(params.get('github') ?? ''));
  const [open, setOpen] = useState<Entry | null>(null);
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
  const loading = github === undefined || (entries.status === 'LoadingFirstPage' && !entries.results.length);
  const late = useSkeletonDelay(loading);
  const groups = byWeek(entries.results);
  const several = repos.length > 1;

  // Before anything is connected the empty state's own action sets it up, so the header stays empty.
  const actions = canManage && (repos.length > 0 || entries.results.length > 0) && (
    <Hint label="GitHub repositories">
      <Button variant="ghost" size={mobile ? 'icon-sm' : 'sm'} aria-label="GitHub" aria-haspopup="dialog" onClick={() => setManage(true)}>
        <GitBranch aria-hidden />
        {!mobile && 'GitHub'}
      </Button>
    </Hint>
  );

  return (
    <>
      <PageHeader trail={[homeCrumb(w, project._id), { label: 'Changelog' }]} actions={actions || undefined} />
      {loading ? (
        <PageBody width="list">{late && <ListSkeleton density="default" rows={6} columns={['88px']} trailingColumns={['64px', '56px']} group />}</PageBody>
      ) : !repos.length && !entries.results.length ? (
        <Empty
          line="Changelog is not set up"
          hint={canManage ? undefined : 'An owner or admin can connect a GitHub repository'}
          action={canManage ? { label: 'Set up changelog', icon: GitBranch, onClick: () => setManage(true) } : undefined}
        />
      ) : !entries.results.length ? (
        <Empty line="No releases yet" hint="Publish a release on GitHub and it shows here" />
      ) : (
        <PageBody width="list">
          <List aria-label="Changelog" columns={['88px']} trailingColumns={['64px', '56px']}>
            {groups.map((g) => [
              <ListGroup key={`g-${g.label}`} label={g.label} count={g.items.length} />,
              ...g.items.map((e) => (
                <ListRow
                  key={e._id}
                  title={e.name}
                  lead={[<span key="t" className="truncate font-mono text-xs text-subtle-foreground">{e.tag}</span>]}
                  meta={[e.prerelease && 'Pre-release', several && e.repo].filter(Boolean).join(' · ') || undefined}
                  trailing={[
                    <span key="i" className="whitespace-nowrap">{e.issues.length ? `${e.issues.length} ${e.issues.length === 1 ? 'issue' : 'issues'}` : ''}</span>,
                    <time key="d" className="whitespace-nowrap" dateTime={new Date(e.publishedAt).toISOString()}>{format(e.publishedAt, 'd MMM')}</time>,
                  ]}
                  onOpen={() => setOpen(e)}
                  menu={[
                    { id: 'open', label: 'Show release', icon: ScrollText, onSelect: () => setOpen(e) },
                    { id: 'github', label: 'Open on GitHub', icon: ArrowUpRight, onSelect: () => void window.open(e.url, '_blank', 'noopener,noreferrer') },
                  ]}
                  menuLabel={`Actions for ${e.name}`}
                />
              )),
            ])}
          </List>
          {entries.status === 'CanLoadMore' && (
            <Button variant="ghost" size="sm" className="mt-4" onClick={() => entries.loadMore(20)}>
              Older releases
            </Button>
          )}
        </PageBody>
      )}
      <Dialog open={open !== null} onOpenChange={(o) => !o && setOpen(null)}>
        {open && <ReleaseNotes entry={open} base={base} />}
      </Dialog>
      {canManage && (
        <GitHubDialog projectId={project._id} projectName={project.name} open={manage} onOpenChange={setManage} />
      )}
    </>
  );
}

/** One GitHub release: its notes, the issues it finished, and a link to it on GitHub. */
function ReleaseNotes({ entry: e, base }: { entry: Entry; base: string }) {
  return (
    <DialogContent size="lg" className="max-h-[calc(100dvh-2rem)] grid-cols-[minmax(0,1fr)] overflow-y-auto">
      <DialogHeader>
        <DialogTitle>{e.name}</DialogTitle>
        <DialogDescription className="flex flex-wrap items-center gap-x-2 text-xs text-subtle-foreground">
          <span className="font-mono">{e.tag}</span>
          <span>{format(e.publishedAt, 'd MMM yyyy')}</span>
          <span>{e.repo}</span>
          {e.prerelease && <span>Pre-release</span>}
          <a href={e.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-0.5 text-muted-foreground hover:text-foreground">
            On GitHub <ArrowUpRight className="size-3" aria-hidden />
          </a>
        </DialogDescription>
      </DialogHeader>
      {e.issues.length > 0 && (
        <section aria-label="Issues in this release">
          <h3 className="type-label mb-1">Issues</h3>
          <ul>
            {e.issues.map((i) => (
              <li key={i._id}>
                <Link to={`${base}/issues/${i._id}`} className="-mx-2 flex h-8 min-w-0 items-center gap-2 rounded-md px-2 text-sm hover:bg-fill-hover">
                  <StatusGlyph s={i.status as StatusKind} />
                  <span className="w-14 shrink-0 font-mono text-xs text-subtle-foreground">{i.key}</span>
                  <span className="truncate">{i.title}</span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}
      {e.notes.trim() ? (
        <Markdown body={e.notes} className="text-sm [&_h1]:text-md [&_h2]:text-sm [&_h3]:text-sm" />
      ) : (
        !e.issues.length && <p className="text-sm text-muted-foreground">No notes</p>
      )}
    </DialogContent>
  );
}
