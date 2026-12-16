import { useEffect, useState } from 'react';
import { useAction, useConvex, useMutation, useQuery } from 'convex/react';
import { Hash, RotateCcw, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import type { FunctionReturnType } from 'convex/server';
import { api } from '../../convex/_generated/api';
import type { Doc, Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { OptionSelect } from '@/components/OptionSelect';
import { DeleteForeverDialog } from '@/components/DeleteForeverDialog';
import { List, ListRow } from '@/components/ui/list-row';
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

type Project = Omit<Doc<'projects'>, 'whatChanged' | 'whatChangedLease'>;
type Deleting = { kind: 'project'; id: Id<'projects'> } | { kind: 'channel'; id: Id<'channels'> };

/**
 * Settings, Archive (KOB-35): archived projects and workspace channels as rows, with Restore and Delete forever in each
 * row's menu, or ticked several at a time. A project can first send its docs, databases and boards elsewhere. A
 * project's own pages, boards and channels are in its settings' Archive: each project that has any is a row under
 * In projects, with what it holds, so this page never points at an empty one.
 */
export function SettingsArchive() {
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

  if (channels === undefined && !archived.length) return <ListSkeleton density="default" rows={3} />;
  if (!all.length)
    return (
      <>
        <Empty line="No archived projects or channels" texture={false} />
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
              meta={project.deletingAt ? 'Being deleted for good' : project.moving ? 'Moving its docs, databases and boards' : undefined}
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
      <SettingsList title="Channels" count={workspaceChannels.length} empty={!workspaceChannels.length}>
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

/** How many projects are asked what they hold: an admin with more opens each project's own Archive. */
const ASKED = 20;

/**
 * The other archive: each project that holds archived pages, boards or channels, as a row that opens its Archive.
 * A project with none is not listed, and with none anywhere the section does not show.
 */
function InEachProject() {
  const w = useWorkspace();
  const all = listedProjects(w).filter((p) => !p.project.deletingAt);
  const projects = all.slice(0, ASKED);
  const more = all.length > ASKED;
  const channels = useQuery(api.channels.archived, { workspaceId: w.workspace._id });
  if (!projects.length) return null;
  return (
    // Shown only once a row is: until then, and with nothing archived anywhere, there is nothing to say. Past the
    // cap it always shows, so the line saying not every project was asked is never hidden.
    <section
      aria-label="In projects"
      data-slot="archive-elsewhere"
      className={cn('mt-8', !more && '[&:not(:has([data-slot=list-row]))]:hidden')}
    >
      <div className="mb-2 flex h-7 items-center">
        <h2 className="type-section">In projects</h2>
      </div>
      <List aria-label="Projects with archived things" density="default" columns={['16px']}>
        {projects.map(({ project, perms }) => (
          <ProjectHolds
            key={project._id}
            project={project}
            docs={perms.docs !== 'none'}
            boards={perms.boards !== 'none'}
            channels={channels && channels.filter((c) => c.projectId === project._id).length}
          />
        ))}
      </List>
      {more && (
        <p className="mt-2 text-xs text-subtle-foreground">
          {ASKED} of {all.length} projects checked. Each project has its own Archive in its settings.
        </p>
      )}
    </section>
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
  const w = useWorkspace();
  const ws = w.workspace._id;
  const client = useConvex();
  // Pages are asked once, not watched: the listing walks every page of the project to find the archived ones, and a
  // live query would walk it again on each edit anywhere in the project. Boards have an index, so they stay live.
  const [pages, setPages] = useState<number | undefined>(undefined);
  useEffect(() => {
    if (!docs) return;
    let live = true;
    client.query(api.docs.list, { workspaceId: ws, projectId: project._id, archived: true }).then(
      (r: FunctionReturnType<typeof api.docs.list>) => {
        // As the project's Archive lists them: a page archived with its parent comes back with it, so only the top one.
        const ids = new Set(r?.docs.map((d) => d._id));
        if (live) setPages((r?.docs ?? []).filter((d) => !d.parentId || !ids.has(d.parentId)).length);
      },
      () => live && setPages(0),
    );
    return () => {
      live = false;
    };
  }, [client, docs, ws, project._id]);
  const boarded = useQuery(api.boards.archived, boards ? { workspaceId: ws, projectId: project._id } : 'skip');
  // Nothing until every answer is in, so a row never grows as counts arrive.
  if ((docs && pages === undefined) || (boards && boarded === undefined) || channels === undefined) return null;
  const counts = [
    [pages ?? 0, 'page', 'pages'],
    [boarded?.length ?? 0, 'board', 'boards'],
    [channels, 'channel', 'channels'],
  ] as const;
  const held = counts.filter(([n]) => n > 0).map(([n, one, many]) => `${n} ${n === 1 ? one : many}`);
  if (!held.length) return null;
  return (
    <ListRow
      title={project.name}
      lead={[<CrumbMark key="m" colour={project.color} />]}
      meta={held.join(' · ')}
      href={`/w/${ws}/p/${project._id}/settings/archive`}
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
          ? 'Its docs, databases and boards are moved'
          : 'Moving its docs, databases and boards. This takes a moment.',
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
        <p className="font-medium">Keep its docs, databases and boards</p>
        {project?.moving ? (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <p role="status" className="text-muted-foreground">
              Moving them to {target?.name ?? 'another project'}…
            </p>
            <Button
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
