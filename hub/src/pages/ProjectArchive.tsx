import { useState } from 'react';
import { makeFunctionReference, type FunctionReturnType } from 'convex/server';
import { useOptionalQuery } from '@/appPages/useOptionalQuery';
import { Button } from '@/components/ui/button';
import { useConvex, useMutation, useQuery } from 'convex/react';
import { Link, useNavigate } from 'react-router';
import { formatDistanceToNowStrict } from 'date-fns';
import { FileText, Hash, LayoutDashboard, RotateCcw, SquareArrowOutUpRight, Trash2, type LucideIcon } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { List, ListRow } from '@/components/ui/list-row';
import { ListSkeleton } from '@/components/ui/skeleton';
import { Empty } from '@/components/ui/empty';
import type { MenuItemSpec } from '@/components/ui/context-menu';
import { DeleteForeverDialog, type DeleteTarget } from '@/components/DeleteForeverDialog';
import { mayDeleteForever } from '@/lib/deleteForever';
import { isAdmin, useProject, useWorkspace } from '@/shell/workspace';
import { errorText } from '@/lib/errors';
import { useChecked, useEscapeClears } from '@/lib/selection';
import { ItemsBar, type Picked } from '@/components/ItemsBar';
import { SettingsList } from '@/pages/SettingsSection';

type ProjectItems = {
  docs: Pick<NonNullable<FunctionReturnType<typeof api.docs.list>>['docs'][number], '_id' | 'title' | 'updatedAt' | 'createdBy'>[];
  channels: FunctionReturnType<typeof api.channels.archived>;
  canEdit: boolean;
  hasBoards: boolean;
};
const ARCHIVE_CAP = 200;
const PROJECT_ITEMS = makeFunctionReference<'query', { workspaceId: string; projectId: string }, ProjectItems | null>('archive:projectItems');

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

/**
 * Project settings > Archive (KOB-35): archived pages, boards and, for owners and admins, channels, as rows. Restore and
 * Delete forever are in each row's menu, or several are ticked at once. Owners and admins are told, in one line at the
 * top, that archived projects and workspace channels are in the workspace's Archive settings.
 */
export function ProjectArchive({ projectId }: { projectId: Id<'projects'> }) {
  const w = useWorkspace();
  const entry = useProject(projectId);
  const client = useConvex();
  const ws = w.workspace._id;
  const base = `/w/${ws}/p/${projectId}`;
  const args = { workspaceId: ws, projectId };
  const result = useOptionalQuery(PROJECT_ITEMS, args);
  const items = result.status === 'ok' ? result.value : null;
  const legacy = result.status === 'missing';
  const askDocs = !!entry && entry.perms.docs !== 'none';
  const askBoards = items?.hasBoards ?? (!!entry && entry.perms.boards !== 'none');
  const docs = useQuery(api.docs.list, legacy && askDocs ? { ...args, archived: true } : 'skip');
  const boards = useQuery(api.boards.archived, askBoards ? args : 'skip');
  const oldChannels = useQuery(api.channels.archived, legacy && isAdmin(w) ? { workspaceId: ws } : 'skip');
  const channels = items?.channels ?? oldChannels;
  const updateDoc = useMutation(api.docs.update);
  const updateBoard = useMutation(api.boards.update);
  const setChannelArchived = useMutation(api.channels.setArchived);
  const [deleting, setDeleting] = useState<Item | null>(null);

  // A page archived with its parent comes back with it, so only the top one is listed.
  const archivedIds = new Set(docs?.docs.map((d) => d._id));
  const canEdit = items?.canEdit ?? docs?.canEdit;
  const roots = items?.docs ?? (docs?.docs ?? []).filter((d) => !d.parentId || !archivedIds.has(d.parentId));
  const pages: Item[] = roots
    .map((d) => ({
      target: { kind: 'doc', id: d._id },
      name: d.title || 'Untitled',
      when: d.updatedAt,
      // A project beyond the sidebar limit has no Project route; open the page by id on the workspace route.
      to: entry ? `${base}/docs/${d._id}` : `/w/${ws}/docs/${d._id}`,
      restore: canEdit ? () => updateDoc({ docId: d._id, archived: false }) : undefined,
      mayDelete: !!canEdit && mayDeleteForever(w, d.createdBy),
    }));
  const boardItems: Item[] = (boards ?? []).map((b) => ({
    target: { kind: 'board', id: b._id },
    name: b.name,
    when: b.updatedAt,
    restore: b.canEdit ? () => updateBoard({ boardId: b._id, archived: false }) : undefined,
    mayDelete: b.canEdit && mayDeleteForever(w, b.createdBy),
  }));
  const channelItems: Item[] = (channels ?? [])
    .filter((c) => c.projectId === projectId)
    .map((c) => ({
      target: { kind: 'channel', id: c._id },
      name: `#${c.name}`,
      when: c.archivedAt,
      restore: () => setChannelArchived({ channelId: c._id, archived: false }),
      mayDelete: true,
    }));
  // Every list it asks for, channels included for an admin: otherwise "Nothing archived" shows before they arrive.
  const loading =
    result.status === 'loading' ||
    (legacy && askDocs && docs === undefined) ||
    (askBoards && boards === undefined) ||
    (legacy && isAdmin(w) && channels === undefined);
  // Ticking several, across the sections, to restore or delete them together (KOB-146).
  const all = [...pages, ...boardItems, ...channelItems].filter((i) => i.restore || i.mayDelete);
  const ids = all.map((i) => i.target.id as string);
  const { checked, toggle, clear, all: tickAll } = useChecked();
  useEscapeClears(checked.size > 0, clear);
  const picked: Picked[] = all.filter((i) => checked.has(i.target.id)).map((i) => ({ kind: i.target.kind as Picked['kind'], id: i.target.id, name: i.name }));
  const ticks = { checked, onCheck: (id: string, range: boolean) => toggle(ids, ids.indexOf(id), range) };

  // Settings, Archive is for owners and admins (pages/Settings.tsx), so only they are sent there.
  const elsewhere = isAdmin(w) && (
    <p data-slot="archive-elsewhere" className="mb-6 text-sm text-muted-foreground">
      Archived projects and workspace channels are in the workspace&apos;s{' '}
      <Link to={`/w/${ws}/settings/archive`} className="text-foreground underline-offset-2 hover:underline">
        Archive settings
      </Link>
      .
    </p>
  );
  if (result.status === 'error' || (result.status === 'ok' && !items))
    return (
      <div role="alert" className="space-y-2 text-sm">
        <p>{result.status === 'error' ? errorText(result.error) : 'This archive is unavailable.'}</p>
        <Button variant="secondary" onClick={() => client.refresh(PROJECT_ITEMS, args)}>Try again</Button>
      </div>
    );
  if (loading) return <ListSkeleton density="default" rows={4} trailingColumns={['120px']} />;
  if (!pages.length && !boardItems.length && !channelItems.length)
    return (
      <>
        {elsewhere}
        <Empty line="Nothing archived" texture={false} />
      </>
    );
  return (
    <div data-selecting={checked.size ? '' : undefined}>
      {elsewhere}
      <Section title="Pages" icon={FileText} items={pages} capped={!legacy && pages.length >= ARCHIVE_CAP} onDelete={setDeleting} ticks={ticks} />
      <Section title="Boards" icon={LayoutDashboard} items={boardItems} capped={boardItems.length >= ARCHIVE_CAP} onDelete={setDeleting} ticks={ticks} />
      <Section title="Channels" icon={Hash} items={channelItems} capped={channelItems.length >= ARCHIVE_CAP} onDelete={setDeleting} ticks={ticks} />
      {picked.length > 0 && (
        <ItemsBar
          workspaceId={ws}
          label="Selected archived things"
          picked={picked}
          shown={ids.length}
          onSelectAll={() => tickAll(ids)}
          restore={all.some((i) => checked.has(i.target.id) && i.restore)}
          remove={all.some((i) => checked.has(i.target.id) && i.mayDelete)}
          archived
          onClear={clear}
        />
      )}
      {deleting && (
        <DeleteForeverDialog
          target={deleting.target}
          open
          archived
          onOpenChange={(open) => {
            if (!open) setDeleting(null);
          }}
        />
      )}
    </div>
  );
}

function Section({
  title,
  icon: Icon,
  items,
  capped,
  onDelete,
  ticks,
}: {
  title: string;
  icon: LucideIcon;
  items: Item[];
  capped?: boolean;
  onDelete: (item: Item) => void;
  ticks: { checked: ReadonlySet<string>; onCheck: (id: string, range: boolean) => void };
}) {
  const navigate = useNavigate();
  const [busy, setBusy] = useState<string | null>(null);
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
    <SettingsList title={title} count={capped ? `${items.length}+` : items.length} empty={!items.length}>
      <List aria-label={`Archived ${title.toLowerCase()}`} density="default" columns={['16px']} trailingColumns={['120px']}>
        {items.map((item) => {
          const menu: MenuItemSpec[] = [
            ...(item.to ? [{ id: 'open', label: 'Open', icon: SquareArrowOutUpRight, onSelect: () => void navigate(item.to!) }] : []),
            ...(item.restore ? [{ id: 'restore', label: 'Restore', icon: RotateCcw, disabled: busy === item.target.id, onSelect: () => void restore(item) }] : []),
            ...(item.mayDelete ? [{ id: 'delete', label: 'Delete forever', icon: Trash2, danger: true, onSelect: () => onDelete(item) }] : []),
          ];
          const tickable = !!(item.restore || item.mayDelete);
          return (
            <ListRow
              key={item.target.id}
              title={item.name}
              lead={[<Icon key="i" className="size-4 text-faint-foreground" aria-hidden />]}
              trailing={[<span key="t">{formatDistanceToNowStrict(item.when, { addSuffix: true })}</span>]}
              href={item.to}
              selected={ticks.checked.has(item.target.id)}
              onSelectedChange={tickable ? (_, range) => ticks.onCheck(item.target.id, range) : undefined}
              menuLabel={`Actions for ${item.name}`}
              menu={menu.length ? menu : undefined}
            />
          );
        })}
      </List>
    </SettingsList>
  );
}
