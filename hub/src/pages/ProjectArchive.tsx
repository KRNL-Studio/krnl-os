import { useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { Link, useParams } from 'react-router';
import { formatDistanceToNowStrict } from 'date-fns';
import { FileText, Hash, LayoutDashboard, RotateCcw, Trash2, type LucideIcon } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { DeleteForeverDialog, type DeleteTarget } from '@/components/DeleteForeverDialog';
import { mayDeleteForever } from '@/lib/deleteForever';
import { PageHeader } from '@/shell/PageHeader';
import { homeCrumb } from '@/shell/crumbs';
import { isAdmin, useProject, useWorkspace } from '@/shell/workspace';
import { errorText } from '@/lib/errors';
import { useChecked, useEscapeClears } from '@/lib/selection';
import { SelectCheck } from '@/components/SelectionBar';
import { ItemsBar, type Picked } from '@/components/ItemsBar';

type Item = {
  target: DeleteTarget;
  name: string;
  /** When it was archived, or last changed before that. */
  when: number;
  /** Where to read it, for an archived page. */
  to?: string;
  restore?: () => Promise<unknown>;
  mayDelete: boolean;
};

/** What is archived in a project (KOB-35): pages, boards and, for owners and admins, channels. Each can be restored, or deleted for good. */
export function ProjectArchive() {
  const { projectId } = useParams();
  const w = useWorkspace();
  const entry = useProject(projectId)!;
  const pid = projectId as Id<'projects'>;
  const ws = w.workspace._id;
  const base = `/w/${ws}/p/${pid}`;
  const docs = useQuery(
    api.docs.list,
    entry.perms.docs !== 'none' ? { workspaceId: ws, projectId: pid, archived: true } : 'skip',
  );
  const boards = useQuery(
    api.boards.archived,
    entry.perms.boards !== 'none' ? { workspaceId: ws, projectId: pid } : 'skip',
  );
  const channels = useQuery(api.channels.archived, isAdmin(w) ? { workspaceId: ws } : 'skip');
  const updateDoc = useMutation(api.docs.update);
  const updateBoard = useMutation(api.boards.update);
  const setChannelArchived = useMutation(api.channels.setArchived);
  const [deleting, setDeleting] = useState<Item | null>(null);

  // A page archived with its parent comes back with it, so only the top one is listed.
  const archivedIds = new Set(docs?.docs.map((d) => d._id));
  const pages: Item[] = (docs?.docs ?? [])
    .filter((d) => !d.parentId || !archivedIds.has(d.parentId))
    .map((d) => ({
      target: { kind: 'doc', id: d._id },
      name: d.title || 'Untitled',
      when: d.updatedAt,
      to: `${base}/docs/${d._id}`,
      restore: docs?.canEdit ? () => updateDoc({ docId: d._id, archived: false }) : undefined,
      mayDelete: !!docs?.canEdit && mayDeleteForever(w, d.createdBy),
    }));
  const boardItems: Item[] = (boards ?? []).map((b) => ({
    target: { kind: 'board', id: b._id },
    name: b.name,
    when: b.updatedAt,
    restore: b.canEdit ? () => updateBoard({ boardId: b._id, archived: false }) : undefined,
    mayDelete: b.canEdit && mayDeleteForever(w, b.createdBy),
  }));
  const channelItems: Item[] = (channels ?? [])
    .filter((c) => c.projectId === pid)
    .map((c) => ({
      target: { kind: 'channel', id: c._id },
      name: `#${c.name}`,
      when: c.archivedAt,
      restore: () => setChannelArchived({ channelId: c._id, archived: false }),
      mayDelete: true,
    }));
  const loading =
    (entry.perms.docs !== 'none' && docs === undefined) || (entry.perms.boards !== 'none' && boards === undefined);
  const nothing = !loading && !pages.length && !boardItems.length && !channelItems.length;
  // Ticking several, across the sections, to restore or delete them together (KOB-146).
  const all = [...pages, ...boardItems, ...channelItems].filter((i) => i.restore || i.mayDelete);
  const ids = all.map((i) => i.target.id as string);
  const { checked, toggle, clear, all: tickAll } = useChecked();
  useEscapeClears(checked.size > 0, clear);
  const picked: Picked[] = all
    .filter((i) => checked.has(i.target.id))
    .map((i) => ({ kind: i.target.kind as Picked['kind'], id: i.target.id, name: i.name }));
  const ticks = { checked, onCheck: (id: string, range: boolean) => toggle(ids, ids.indexOf(id), range) };

  return (
    <>
      <PageHeader trail={[homeCrumb(w, pid), { label: 'Archive' }]} />
      <div className="animate-rise mx-auto w-full max-w-3xl px-4 py-6 sm:px-6 sm:py-8">
        <p className="text-base text-muted-foreground">
          What is archived in {entry.project.name}. Restore anything to put it back where it was. Deleting it forever
          cannot be undone.
        </p>
        {loading && <p className="mt-8 text-base text-muted-foreground">Loading…</p>}
        {nothing && (
          <Card variant="padded" className="mt-6 text-base text-muted-foreground">
            Nothing in {entry.project.name} is archived.
          </Card>
        )}
        <div data-selecting={checked.size ? '' : undefined}>
          <Section title="Pages" icon={FileText} items={pages} onDelete={setDeleting} ticks={ticks} />
          <Section title="Boards" icon={LayoutDashboard} items={boardItems} onDelete={setDeleting} ticks={ticks} />
          <Section title="Channels" icon={Hash} items={channelItems} onDelete={setDeleting} ticks={ticks} />
        </div>
        {picked.length > 0 && (
          <ItemsBar
            workspaceId={ws}
            label="Selected archived things"
            picked={picked}
            shown={ids.length}
            onSelectAll={() => tickAll(ids)}
            restore={all.some((i) => checked.has(i.target.id) && i.restore)}
            remove={all.some((i) => checked.has(i.target.id) && i.mayDelete)}
            onClear={clear}
          />
        )}
      </div>
      {deleting && (
        <DeleteForeverDialog
          target={deleting.target}
          open
          onOpenChange={(open) => {
            if (!open) setDeleting(null);
          }}
        />
      )}
    </>
  );
}

function Section({
  title,
  icon: Icon,
  items,
  onDelete,
  ticks,
}: {
  title: string;
  icon: LucideIcon;
  items: Item[];
  onDelete: (item: Item) => void;
  ticks: { checked: ReadonlySet<string>; onCheck: (id: string, range: boolean) => void };
}) {
  const [busy, setBusy] = useState<string | null>(null);
  if (!items.length) return null;
  const restore = async (item: Item) => {
    setBusy(item.target.id);
    try {
      await item.restore!();
      toast.success(`${item.name} is restored`);
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(null);
    }
  };
  return (
    <section aria-label={title} className="mt-8">
      <h2 className="flex items-center gap-2 text-md font-semibold">
        <Icon className="size-4 text-muted-foreground" aria-hidden /> {title}
      </h2>
      <Card render={<ul />} variant="list" className="mt-3">
        {items.map((item) => (
          <li key={item.target.id} data-select-row className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
            {(item.restore || item.mayDelete) && (
              <SelectCheck
                name={item.name}
                checked={ticks.checked.has(item.target.id)}
                onCheck={(range) => ticks.onCheck(item.target.id, range)}
              />
            )}
            {/* At least 160px for the name: on a phone the actions go under it rather than squeezing it. */}
            <div className="min-w-0 flex-1 basis-40 text-base">
              {item.to ? (
                <Link to={item.to} className="block truncate font-medium hover:underline">
                  {item.name}
                </Link>
              ) : (
                <p className="truncate font-medium">{item.name}</p>
              )}
              <p className="text-xs text-muted-foreground">
                {formatDistanceToNowStrict(item.when, { addSuffix: true })}
              </p>
            </div>
            <div className="ml-auto flex shrink-0 gap-1">
              {item.restore && (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy === item.target.id}
                  onClick={() => void restore(item)}
                  aria-label={`Restore ${item.name}`}
                >
                  <RotateCcw /> Restore
                </Button>
              )}
              {item.mayDelete && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-destructive"
                  aria-haspopup="dialog"
                  aria-label={`Delete ${item.name} forever`}
                  onClick={() => onDelete(item)}
                >
                  <Trash2 /> Delete forever
                </Button>
              )}
            </div>
          </li>
        ))}
      </Card>
    </section>
  );
}
