import { useEffect, useState } from 'react';
import { useAction, useConvex, useMutation, useQuery } from 'convex/react';
import { useSearchParams } from 'react-router';
import { ProjectArchive } from './ProjectArchive';
import { Hash, RotateCcw, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { getFunctionName, makeFunctionReference, type FunctionReturnType } from 'convex/server';
import { api } from '../../shared/api';
import type { Doc, Id } from '../../shared/api';
import { Button } from '@/components/ui/button';
import { OptionSelect } from '@/components/OptionSelect';
import { DeleteForeverDialog } from '@/components/DeleteForeverDialog';
import { List, ListRow } from '@/components/ui/list-row';
import { useSkeletonDelay } from '@/shell/QueryState';
import { ListSkeleton } from '@/components/ui/skeleton';
import { Empty } from '@/components/ui/empty';
import { CrumbMark } from '@/components/ui/breadcrumb';
import { listedProjects } from '@/shell/projectPages';
import { useWorkspace } from '@/shell/workspace';
import { errorText } from '@/lib/errors';
import { cn } from '@/lib/utils';
import { useChecked, useEscapeClears } from '@/lib/selection';
import { ItemsBar, type Picked } from '@/components/ItemsBar';
import { SettingsList } from '@/pages/SettingsSection';
import { isMissingFunction } from '@/appPages/core';
import { knownMissing, rememberMissing } from '@/appPages/missing';

type Project = Omit<Doc<'projects'>, 'whatChanged' | 'whatChangedLease'>;
type Deleting = { kind: 'project'; id: Id<'projects'> } | { kind: 'channel'; id: Id<'channels'> };

/**
 * Settings, Archive (KOB-35): archived projects and workspace channels as rows, with Restore and Delete forever in each
 * row's menu, or ticked several at a time. A project can first send its docs, databases and boards elsewhere. A
 * project's own pages, boards and channels are in its settings' Archive: each project that has any is a row under
 * In projects, with what it holds, so this page never points at an empty one.
 */
export function SettingsArchive() {
  const [params] = useSearchParams();
  // A project beyond the sidebar limit has no project settings route in the shell.
  const project = params.get('project');
  return project ? <ProjectArchive projectId={project as Id<'projects'>} /> : <WorkspaceArchive />;
}

function WorkspaceArchive() {
  const w = useWorkspace();
  const update = useMutation(api.projects.update);
  const setChannelArchived = useMutation(api.channels.setArchived);
  const channels = useQuery(api.channels.archived, { workspaceId: w.workspace._id });
  const [deleting, setDeleting] = useState<Deleting | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const archived = w.projects.filter((p) => p.project.status === 'archived').map((p) => p.project);
  const live = deleting?.kind === 'project' ? w.projects.find((p) => p.project._id === deleting.id)?.project : undefined;
  const workspaceChannels = (channels ?? []).filter((c) => !c.projectId);
  // Ticking several projects and channels to restore or delete them together (KOB-146).
  const all: Picked[] = [
    ...archived.map((p) => ({ kind: 'project' as const, id: p._id, name: p.name })),
    ...workspaceChannels.map((c) => ({ kind: 'channel' as const, id: c._id, name: `#${c.name}` })),
  ];
  const ids = all.map((p) => p.id);
  const { checked, toggle, clear, all: tickAll } = useChecked();
  useEscapeClears(checked.size > 0, clear);
  const picked = all.filter((p) => checked.has(p.id));
  const tick = (id: string) => (_: boolean, range: boolean) => toggle(ids, ids.indexOf(id), range);
  const act = async (id: string, run: () => Promise<unknown>, done: string) => {
    setBusy(id);
    try {
      await run();
      toast.success(done);
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(null);
    }
  };
  const restore = (project: Project) =>
    act(project._id, () => update({ projectId: project._id, status: 'active' }), `${project.name} is back in the sidebar`);

  const loading = channels === undefined && !archived.length;
  const showSkeleton = useSkeletonDelay(loading);
  if (loading) return showSkeleton ? <ListSkeleton density="default" rows={3} /> : null;
  if (!all.length)
    return (
      <>
        <Empty line="No archived projects or workspace channels" texture={false} />
        <InEachProject />
      </>
    );
  return (
    <div data-selecting={checked.size ? '' : undefined}>
      <SettingsList title="Projects" count={archived.length} empty={!archived.length}>
        <List aria-label="Archived projects" density="default" columns={['16px']}>
          {archived.map((project) => (
            <ListRow
              key={project._id}
              title={project.name}
              lead={[<CrumbMark key="m" colour={project.color} />]}
              meta={project.deletingAt ? 'Being deleted for good' : project.moving ? 'Moving its docs, databases and canvases' : undefined}
              selected={checked.has(project._id)}
              onSelectedChange={tick(project._id)}
              menuLabel={`Actions for ${project.name}`}
              menu={[
                ...(project.deletingAt
                  ? []
                  : [{ id: 'restore', label: 'Restore', icon: RotateCcw, disabled: busy === project._id || !!project.moving, onSelect: () => void restore(project) }]),
                // Being deleted already: the dialog says so, or, if a batch failed, carries it on.
                { id: 'delete', label: 'Delete forever', icon: Trash2, danger: true, onSelect: () => setDeleting({ kind: 'project', id: project._id }) },
              ]}
            />
          ))}
        </List>
      </SettingsList>
      <SettingsList
        title="Channels"
        count={workspaceChannels.length > 0 && (channels?.length ?? 0) >= ARCHIVE_CAP ? `${workspaceChannels.length}+` : workspaceChannels.length}
        empty={!workspaceChannels.length}
      >
        <List aria-label="Archived workspace channels" density="default" columns={['16px']}>
          {workspaceChannels.map((c) => (
            <ListRow
              key={c._id}
              title={c.name}
              lead={[<Hash key="h" className="size-4 text-faint-foreground" aria-hidden />]}
              selected={checked.has(c._id)}
              onSelectedChange={tick(c._id)}
              menuLabel={`Actions for #${c.name}`}
              menu={[
                {
                  id: 'restore',
                  label: 'Restore',
                  icon: RotateCcw,
                  disabled: busy === c._id,
                  onSelect: () => void act(c._id, () => setChannelArchived({ channelId: c._id, archived: false }), `#${c.name} is restored`),
                },
                { id: 'delete', label: 'Delete forever', icon: Trash2, danger: true, onSelect: () => setDeleting({ kind: 'channel', id: c._id }) },
              ]}
            />
          ))}
        </List>
      </SettingsList>
      <InEachProject />
      {picked.length > 0 && (
        <ItemsBar
          workspaceId={w.workspace._id}
          label="Selected archived projects and channels"
          picked={picked}
          shown={ids.length}
          onSelectAll={() => tickAll(ids)}
          restore
          remove
          archived
          onClear={clear}
        />
      )}
      {deleting && (
        <DeleteForeverDialog
          target={deleting}
          open
          archived
          onOpenChange={(open) => {
            if (!open) setDeleting(null);
          }}
          before={
            // The project as it is now: another tab may have started deleting it since the dialog opened.
            live && !live.deletingAt ? <BeforeDeleting projectId={live._id} /> : undefined
          }
        />
      )}
    </div>
  );
}

/** How many projects are asked what they hold, one by one, on a backend without `archive:projectCounts`. */
const ASKED = 20;
/** Archived board and channel queries stop at 200 rows; show "200+" when a list reaches that cap. */
const ARCHIVE_CAP = 200;
/** Legacy docs:list stops at 1000 rows. */
const DOCS_LIST_CAP = 1000;

/** What one project holds archived, as `archive:projectCounts` answers (krnl-api functions/archive.rs). */
type Held = {
  projectId: Id<'projects'>;
  name?: string;
  color?: string;
  pages: number;
  boards: number;
  channels: number;
  cap?: number;
};
/** Fall back to one query per project if an older core lacks this function. */
const PROJECT_COUNTS = makeFunctionReference<'query', { workspaceId: string }, Held[]>('archive:projectCounts');

/** Only a missing function permits the legacy per-project requests. */
function useProjectCounts(workspaceId: string, attempt: number): Held[] | Error | null | undefined {
  const client = useConvex();
  const name = getFunctionName(PROJECT_COUNTS);
  const missing = knownMissing(client, name);
  const [answer, setAnswer] = useState<{ client: object; workspaceId: string; attempt: number; value: Held[] | Error | null }>();
  useEffect(() => {
    if (missing) return;
    let live = true;
    client.query(PROJECT_COUNTS, { workspaceId }).then(
      (value: Held[]) => live && setAnswer({ client, workspaceId, attempt, value }),
      (e: unknown) => {
        const absent = isMissingFunction(e);
        if (absent) rememberMissing(client, name);
        if (live) setAnswer({ client, workspaceId, attempt, value: absent ? null : archiveError(e) });
      },
    );
    return () => {
      live = false;
    };
  }, [client, name, workspaceId, missing, attempt]);
  if (missing) return null;
  return answer?.client === client && answer.workspaceId === workspaceId && answer.attempt === attempt ? answer.value : undefined;
}

/**
 * The other archive: each project that holds archived pages, boards or channels, as a row that opens its Archive.
 * A project with none is not listed, and with none anywhere the section does not show. The core counts every
 * project in one call; a backend without that asks each of the first ASKED projects.
 */
function InEachProject() {
  const w = useWorkspace();
  const all = listedProjects(w).filter((p) => !p.project.deletingAt);
  const [attempt, retry] = useState(0);
  const counts = useProjectCounts(w.workspace._id, attempt);
  if (counts === undefined) return null;
  if (counts instanceof Error) return <ArchiveError error={counts} retry={() => retry(attempt + 1)} />;
  if (counts === null) return all.length ? <AskEachProject all={all} /> : null;
  const known = new Set(w.projects.map(({ project }) => project._id));
  const held = new Map(counts.map((c) => [c.projectId, c]));
  return (
    <ElsewhereSection>
      {all.map(({ project }) => {
        const c = held.get(project._id);
        return c && <HoldsRow key={project._id} project={project} {...c} />;
      })}
      {counts.map((c) => c.name && !known.has(c.projectId) && (
        <HoldsRow
          key={c.projectId}
          project={{ _id: c.projectId, name: c.name, color: c.color ?? w.workspace.color }}
          outsideSidebar
          {...c}
        />
      ))}
    </ElsewhereSection>
  );
}

/** "In projects", which shows only once it has a row (with nothing archived anywhere there is nothing to say). Past
 *  the cap it always shows, so the line saying not every project was asked is never hidden. */
function ElsewhereSection({ more, children }: { more?: { asked: number; of: number }; children: React.ReactNode }) {
  return (
    <section
      aria-label="In projects"
      data-slot="archive-elsewhere"
      className={cn('mt-8', !more && '[&:not(:has([data-slot=list-row]))]:hidden')}
    >
      <div className="mb-2 flex h-7 items-center">
        <h2 className="type-section">In projects</h2>
      </div>
      <List aria-label="Projects with archived things" density="default" columns={['16px']}>
        {children}
      </List>
      {more && (
        <p className="mt-2 text-xs text-subtle-foreground">
          {more.asked} of {more.of} projects checked. Each project has its own Archive in its settings.
        </p>
      )}
    </section>
  );
}

/** A backend without `archive:projectCounts`: each of the first ASKED projects is asked. */
function AskEachProject({ all }: { all: ReturnType<typeof listedProjects> }) {
  const w = useWorkspace();
  const projects = all.slice(0, ASKED);
  const channels = useQuery(api.channels.archived, { workspaceId: w.workspace._id });
  return (
    <ElsewhereSection more={all.length > ASKED ? { asked: ASKED, of: all.length } : undefined}>
      {projects.map(({ project, perms }) => (
        <ProjectHolds
          key={project._id}
          project={project}
          docs={perms.docs !== 'none'}
          boards={perms.boards !== 'none'}
          channels={channels && channels.filter((c) => c.projectId === project._id).length}
        />
      ))}
    </ElsewhereSection>
  );
}

/** One project's archived pages, boards and channels, counted, or nothing when it holds none. */
function ProjectHolds({
  project,
  docs,
  boards,
  channels,
}: {
  project: Pick<Project, '_id' | 'name' | 'color'>;
  docs: boolean;
  boards: boolean;
  channels: number | undefined;
}) {
  const ws = useWorkspace().workspace._id;
  const client = useConvex();
  // Pages are asked once, not watched: the listing walks every page of the project to find the archived ones, and a
  // live query would walk it again on each edit anywhere in the project. Boards have an index, so they stay live.
  const [pages, setPages] = useState<number | Error>();
  const [attempt, retry] = useState(0);
  useEffect(() => {
    if (!docs) return;
    let live = true;
    client.query(api.docs.list, { workspaceId: ws, projectId: project._id, archived: true }).then(
      (r: FunctionReturnType<typeof api.docs.list>) => {
        // As the project's Archive lists them: a page archived with its parent comes back with it, so only the top one.
        const ids = new Set(r?.docs.map((d) => d._id));
        if (live) setPages((r?.docs ?? []).filter((d) => !d.parentId || !ids.has(d.parentId)).length);
      },
      (e: unknown) => live && setPages(archiveError(e)),
    );
    return () => {
      live = false;
    };
  }, [client, docs, ws, project._id, attempt]);
  const boarded = useQuery(api.boards.archived, boards ? { workspaceId: ws, projectId: project._id } : 'skip');
  if (pages instanceof Error)
    return <ArchiveError project={project.name} error={pages} retry={() => { setPages(undefined); retry(attempt + 1); }} />;
  // Nothing until every answer is in, so a row never grows as counts arrive.
  if ((docs && pages === undefined) || (boards && boarded === undefined) || channels === undefined) return null;
  return (
    <HoldsRow
      project={project}
      pages={pages ?? 0}
      boards={boarded?.length ?? 0}
      channels={channels}
      caps={{ pages: DOCS_LIST_CAP, boards: ARCHIVE_CAP, channels: ARCHIVE_CAP }}
    />
  );
}

function archiveError(error: unknown) {
  const timeout = error instanceof Error && /timed out|timeout/i.test(error.message);
  return new Error(timeout ? 'The request timed out.' : errorText(error));
}

function ArchiveError({ error, retry, project }: { error: Error; retry: () => void; project?: string }) {
  return (
    <div role="alert" data-slot="list-row" className="flex flex-wrap items-center gap-2 py-2 text-sm">
      <span>Could not read the archive{project ? ` for ${project}` : ''}. {error.message}</span>
      <Button size="sm" variant="secondary" onClick={retry}>Try again</Button>
    </div>
  );
}

/** A project's row: what it holds archived, and the way to its Archive. Nothing when it holds none. */
function HoldsRow({
  project,
  pages,
  boards,
  channels,
  cap,
  caps,
  outsideSidebar,
}: {
  cap?: number;
  caps?: { pages?: number; boards?: number; channels?: number };
  outsideSidebar?: boolean;
  project: Pick<Project, '_id' | 'name' | 'color'>;
  pages: number;
  boards: number;
  channels: number;
}) {
  const w = useWorkspace();
  const counts = [
    [pages, 'page', 'pages', caps?.pages ?? cap],
    [boards, 'canvas', 'canvases', caps?.boards ?? cap],
    [channels, 'channel', 'channels', caps?.channels ?? cap],
  ] as const;
  const held = counts
    .filter(([n]) => n > 0)
    .map(([n, one, many, limit]) => `${n.toLocaleString('en-GB')}${limit !== undefined && n >= limit ? '+' : ''} ${n === 1 ? one : many}`);
  if (!held.length) return null;
  return (
    <ListRow
      title={project.name}
      lead={[<CrumbMark key="m" colour={project.color} />]}
      meta={held.join(' · ')}
      href={outsideSidebar
        ? `/w/${w.workspace._id}/settings/archive?project=${project._id}`
        : `/w/${w.workspace._id}/p/${project._id}/settings/archive`}
    />
  );
}

/** What to settle before a project goes: move its knowledge elsewhere, if it is wanted, and unlink it from what changed? first. */
function BeforeDeleting({ projectId }: { projectId: Id<'projects'> }) {
  const w = useWorkspace();
  const project = w.projects.find((p) => p.project._id === projectId)?.project;
  // A project another move goes through cannot take this one too.
  const others = w.projects.filter(
    (p) =>
      p.project._id !== projectId &&
      p.project.status !== 'archived' &&
      !p.project.deletingAt &&
      !p.project.moving &&
      !p.project.movingIn,
  );
  const [to, setTo] = useState('');
  const [busy, setBusy] = useState(false);
  // Where this dialog moved them, so a finished move says so rather than offering itself again.
  const [moved, setMoved] = useState<Id<'projects'>>();
  const start = useMutation(api.moveKnowledge.start);
  // The dialog's own preview, shared with it: it says when the project is going rather than failing, so a deletion
  // another tab starts leaves this page standing.
  const preview = useQuery(api.deleteForever.whatGoes, { target: { kind: 'project', id: projectId } });
  const unlink = useAction(api.whatChanged.unlink);
  const target = w.projects.find((p) => p.project._id === project?.moving?.to)?.project;

  /** Starts a move, or carries on one whose next batch failed. */
  const move = async (dest: Id<'projects'>) => {
    setBusy(true);
    try {
      const { done } = await start({ projectId, to: dest });
      setMoved(dest);
      toast.success(
        done
          ? 'Its docs, databases and canvases are moved'
          : 'Moving its docs, databases and canvases. This takes a moment.',
      );
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const letGo = async (productId: string, name: string) => {
    setBusy(true);
    try {
      const { notice } = await unlink({ projectId, productId });
      toast.success(notice ?? `${name} is unlinked`);
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  if (!preview || preview.deleting) return null;
  const links = preview.links ?? [];
  return (
    <div className="grid gap-3 rounded-lg border border-border p-3 text-sm">
      <div className="grid gap-1.5">
        <p className="font-medium">Keep its docs, databases and canvases</p>
        {project?.moving ? (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <p role="status" className="text-muted-foreground">
              Moving them to {target?.name ?? 'another project'}…
            </p>
            <Button
              requiresServer
              type="button"
              variant="link"
              size="sm"
              className="h-auto p-0"
              disabled={busy}
              onClick={() => void move(project.moving!.to)}
            >
              Carry on if it has stopped
            </Button>
          </div>
        ) : moved ? (
          <p role="status" className="text-muted-foreground">
            Moved to {w.projects.find((p) => p.project._id === moved)?.project.name ?? 'the other project'}, in a folder
            named {project?.name}.
          </p>
        ) : others.length ? (
          <>
            <p className="text-muted-foreground">
              They go to a folder named {project?.name} there, letting in the same people. Issues and chat go with the
              project.
            </p>
            <div className="flex flex-wrap gap-2">
              <OptionSelect
                aria-label="Move them to"
                size="sm"
                value={to}
                onChange={setTo}
                options={[
                  { value: '', label: 'Choose a project' },
                  ...others.map((p) => ({ value: p.project._id, label: p.project.name })),
                ]}
                // Its width comes from the row (w-0, then flex-1), never from the name chosen, so a long one is cut
                // short instead of widening the dialog past a phone's screen.
                className="w-0 flex-1"
              />
              <Button
                requiresServer
                type="button"
                variant="secondary"
                size="sm"
                disabled={!to || busy}
                onClick={() => void move(to as Id<'projects'>)}
              >
                Move them
              </Button>
            </div>
          </>
        ) : (
          <p className="text-muted-foreground">There is no other active project to move them to.</p>
        )}
      </div>
      {!!links.length && (
        <div className="grid gap-1.5 border-t pt-3">
          <p className="font-medium">Linked to Releases</p>
          <p className="text-muted-foreground">
            Unlink each product first, so its token is revoked. The product itself is not touched.
          </p>
          {links.map((l) => (
            <div key={l.productId} className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate">{l.name ?? l.slug ?? 'A product'}</span>
              <Button
                requiresServer
                type="button"
                variant="secondary"
                size="sm"
                disabled={busy}
                onClick={() => void letGo(l.productId, l.name ?? 'The product')}
              >
                Unlink
              </Button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
