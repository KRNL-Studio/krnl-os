import { useState } from 'react';
import { useAction, useMutation, useQuery } from 'convex/react';
import { Hash, RotateCcw, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Doc, Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { OptionSelect } from '@/components/OptionSelect';
import { DeleteForeverDialog } from '@/components/DeleteForeverDialog';
import { ProjectMark } from '@/shell/ProjectMark';
import { useWorkspace } from '@/shell/workspace';
import { errorText } from '@/lib/errors';
import { useChecked, useEscapeClears } from '@/lib/selection';
import { SelectCheck } from '@/components/SelectionBar';
import { ItemsBar, type Picked } from '@/components/ItemsBar';
import { SettingsSection } from '@/pages/SettingsSection';

type Project = Omit<Doc<'projects'>, 'whatChanged' | 'whatChangedLease'>;
type Deleting = { kind: 'project'; id: Id<'projects'> } | { kind: 'channel'; id: Id<'channels'> };

/**
 * Settings, Archive (KOB-35): archived projects and workspace channels, to restore, or to delete for good. A project
 * can first send its docs, databases and boards elsewhere. A project's own channels are in its Archive page.
 */
export function SettingsArchive() {
  const w = useWorkspace();
  const update = useMutation(api.projects.update);
  const setChannelArchived = useMutation(api.channels.setArchived);
  const channels = useQuery(api.channels.archived, { workspaceId: w.workspace._id });
  const [deleting, setDeleting] = useState<Deleting | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const archived = w.projects.filter((p) => p.project.status === 'archived').map((p) => p.project);
  const live =
    deleting?.kind === 'project' ? w.projects.find((p) => p.project._id === deleting.id)?.project : undefined;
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
  const tick = (p: Picked) => (
    <SelectCheck name={p.name} checked={checked.has(p.id)} onCheck={(range) => toggle(ids, ids.indexOf(p.id), range)} />
  );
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
    act(
      project._id,
      () => update({ projectId: project._id, status: 'active' }),
      `${project.name} is back in the sidebar`,
    );
  return (
    <section aria-labelledby="archived-projects" data-selecting={checked.size ? '' : undefined}>
      <SettingsSection
        id="archived-projects"
        title="Archived projects"
        desc="Archived projects are out of the sidebar, with everything in them. Restore one to bring it back. Deleting one forever cannot be undone, so move its docs, databases and boards to another project first if you want to keep them."
      >
        {archived.length ? (
          <Card render={<ul />} variant="list" className="animate-rise">
            {archived.map((project) => (
              <li key={project._id} data-select-row className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
                {tick({ kind: 'project', id: project._id, name: project.name })}
                {/* At least 160px for the name: on a phone the actions go under it rather than squeezing it. */}
                <div className="min-w-0 flex-1 basis-40 text-base font-medium">
                  <ProjectMark name={project.name} color={project.color} />
                  {project.deletingAt ? (
                    <p className="text-xs font-normal text-muted-foreground">Being deleted for good…</p>
                  ) : project.moving ? (
                    <p className="text-xs font-normal text-muted-foreground">Moving its docs, databases and boards…</p>
                  ) : null}
                </div>
                <div className="ml-auto flex shrink-0 gap-1">
                  {!project.deletingAt && (
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={busy === project._id || !!project.moving}
                      aria-label={`Restore ${project.name}`}
                      onClick={() => void restore(project)}
                    >
                      <RotateCcw /> Restore
                    </Button>
                  )}
                  {/* Being deleted already: the dialog says so, or, if a batch failed, carries it on. */}
                  <Button
                    variant="ghost"
                    size="sm"
                    className="text-destructive"
                    aria-haspopup="dialog"
                    aria-label={`Delete ${project.name} forever`}
                    onClick={() => setDeleting({ kind: 'project', id: project._id })}
                  >
                    <Trash2 /> Delete forever
                  </Button>
                </div>
              </li>
            ))}
          </Card>
        ) : (
          <Card variant="padded" className="text-base text-muted-foreground">
            No project is archived.
          </Card>
        )}
      </SettingsSection>
      {!!workspaceChannels.length && (
        <SettingsSection title="Archived workspace channels">
          <Card render={<ul />} variant="list" className="animate-rise">
            {workspaceChannels.map((c) => (
              <li key={c._id} data-select-row className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
                {tick({ kind: 'channel', id: c._id, name: `#${c.name}` })}
                <p className="flex min-w-0 flex-1 basis-40 items-center gap-1 text-base font-medium">
                  <Hash className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                  <span className="truncate">{c.name}</span>
                </p>
                <div className="ml-auto flex shrink-0 gap-1">
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy === c._id}
                    aria-label={`Restore #${c.name}`}
                    onClick={() =>
                      void act(
                        c._id,
                        () => setChannelArchived({ channelId: c._id, archived: false }),
                        `#${c.name} is restored`,
                      )
                    }
                  >
                    <RotateCcw /> Restore
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="text-destructive"
                    aria-haspopup="dialog"
                    aria-label={`Delete #${c.name} forever`}
                    onClick={() => setDeleting({ kind: 'channel', id: c._id })}
                  >
                    <Trash2 /> Delete forever
                  </Button>
                </div>
              </li>
            ))}
          </Card>
        </SettingsSection>
      )}
      {picked.length > 0 && (
        <ItemsBar
          workspaceId={w.workspace._id}
          label="Selected archived projects and channels"
          picked={picked}
          shown={ids.length}
          onSelectAll={() => tickAll(ids)}
          restore
          remove
          onClear={clear}
        />
      )}
      {deleting && (
        <DeleteForeverDialog
          target={deleting}
          open
          onOpenChange={(open) => {
            if (!open) setDeleting(null);
          }}
          before={
            // The project as it is now: another tab may have started deleting it since the dialog opened.
            live && !live.deletingAt ? <BeforeDeleting projectId={live._id} /> : undefined
          }
        />
      )}
    </section>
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
    <div className="grid gap-3 rounded-lg bg-muted p-3 text-sm">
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
                variant="outline"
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
          <p className="font-medium">Linked to what changed?</p>
          <p className="text-muted-foreground">
            Unlink each product first, so its token is revoked. The product itself stays in what changed? as it is.
          </p>
          {links.map((l) => (
            <div key={l.productId} className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate">{l.name ?? l.slug ?? 'A product'}</span>
              <Button
                type="button"
                variant="outline"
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
