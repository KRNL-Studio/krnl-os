import { useMemo, useRef, useState, type FormEvent } from 'react';
import { useMutation, useQuery } from 'convex/react';
import {
  Bookmark,
  Check,
  CircleDashed,
  Clock,
  Folder,
  MapPin,
  MoreHorizontal,
  SignalHigh,
  Tag,
  UserRound,
} from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../shared/api';
import type { Id } from '../../shared/api';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Hint } from '@/components/Hint';
import { DisplayRow, DisplaySection, DisplaySwitch } from '@/components/ui/toolbar';
import { DropdownMenu, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { MenuPopup } from '@/components/ui/context-menu';
import { OptionSelect } from '@/components/OptionSelect';
import type { FolderTree } from '@/folders/model';
import { errorText } from '@/lib/errors';
import { composing } from '@/lib/keys';
import type { FilterField, FilterValue } from '@/lib/filters';
import { cn } from '@/lib/utils';
import {
  FIRST_DIR,
  SORT_KEYS,
  cleanView,
  isDefaultView,
  sameView,
  type IssueView,
  type SavedIssueView,
  type SortDir,
  type SortKey,
} from '../../shared/issueView';
import { Dots } from './Dots';
import { PRIORITIES, PriorityIcon, STATUS, STATUSES } from './meta';
import { FIELD, NEGATABLE, YES } from './filterModel';

/** A label that can be filtered by, with how many issues carry it (not known for one only the address names). */
export type LabelChoice = { label: string; count?: number };

const WHO_VALUES: FilterValue[] = [
  { id: 'me', label: 'Me', icon: UserRound },
  { id: 'agents', label: 'Agents' },
  { id: 'none', label: 'No one' },
];

/**
 * The fields of the issues list's one Filter control (spec 3.5): Assignee, Folder (when the project has folders),
 * Status, Priority, Label, Pinned and Stale. Typing a word no field matches offers "Title contains".
 */
export function useIssueFields({
  tree,
  labels,
  selectedLabels,
}: {
  tree: FolderTree;
  labels: LabelChoice[];
  selectedLabels: string[];
}) {
  const labelKey = [...labels.map((l) => l.label), '|', ...selectedLabels].join('\n');
  return useMemo<FilterField[]>(() => {
    const known = new Set(labels.map((l) => l.label));
    const labelValues: FilterValue[] = [
      ...labels.map((l) => l.label),
      ...selectedLabels.filter((l) => !known.has(l)),
    ].map((l) => ({ id: l, label: l }));
    const fields: FilterField[] = [
      { id: FIELD.assignee, label: 'Assignee', icon: UserRound, single: true, values: () => WHO_VALUES },
    ];
    if (tree.folders.length)
      fields.push({
        id: FIELD.folder,
        label: 'Folder',
        icon: Folder,
        single: true,
        values: () => [
          { id: 'none', label: 'Not in a folder' },
          ...tree.flat.map(({ folder }) => ({ id: folder._id, label: tree.path(folder._id) })),
        ],
      });
    fields.push(
      {
        id: FIELD.status,
        label: 'Status',
        icon: CircleDashed,
        values: () => STATUSES.map((s) => ({ id: s, label: STATUS[s].label, glyph: <Dots status={s} decorative /> })),
      },
      {
        id: FIELD.priority,
        label: 'Priority',
        icon: SignalHigh,
        values: () =>
          PRIORITIES.map((p) => ({ id: String(p.value), label: p.label, glyph: <PriorityIcon priority={p.value} /> })),
      },
      { id: FIELD.label, label: 'Label', icon: Tag, values: () => labelValues },
      {
        id: FIELD.pinned,
        label: 'Pinned',
        icon: MapPin,
        single: true,
        values: () => [{ id: YES, label: 'Pinned in dev mode' }],
      },
      {
        id: FIELD.stale,
        label: 'Stale',
        icon: Clock,
        single: true,
        values: () => [{ id: YES, label: 'Waiting over 3 days' }],
      },
    );
    return fields.map((f) => ({ ...f, only: !NEGATABLE.has(f.id) }));
    // The tree and labels are named by their contents, so a fresh array each render does not rebuild the fields.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tree, labelKey]);
}

/* ------------------------------------------------------------------ Display */

const SORT_LABEL: Record<SortKey, string> = {
  priority: 'Priority',
  updated: 'Updated',
  created: 'Created',
  due: 'Due date',
  title: 'Title',
};
/** What ascending and descending mean for each sort, in words. */
const DIR_LABEL: Record<SortKey, Record<SortDir, string>> = {
  priority: { desc: 'Highest first', asc: 'Lowest first' },
  updated: { desc: 'Newest first', asc: 'Oldest first' },
  created: { desc: 'Newest first', asc: 'Oldest first' },
  due: { asc: 'Soonest first', desc: 'Latest first' },
  title: { asc: 'A to Z', desc: 'Z to A' },
};
const BOARD_ORDER = 'rank';
const SORT_CHOICES = [
  { value: BOARD_ORDER, label: 'Manual' },
  ...SORT_KEYS.map((k) => ({ value: k, label: SORT_LABEL[k] })),
];

/**
 * What the Display popover holds for issues (spec 3.5): the order, whether Done and Canceled open folded, and the
 * views you saved. The order applies to the list; the board keeps the order dragging gives it.
 */
export function IssueDisplay({
  projectId,
  view,
  set,
  replace,
  sortable,
  showClosed,
  onShowClosed,
}: {
  projectId: Id<'projects'>;
  view: IssueView;
  set: (patch: Partial<IssueView>) => void;
  replace: (view: IssueView) => void;
  sortable: boolean;
  showClosed: boolean;
  onShowClosed: (v: boolean) => void;
}) {
  const { sort } = view;
  return (
    <>
      {sortable && (
        <DisplaySection>
          <DisplayRow label="Ordering">
            <OptionSelect
              size="sm"
              aria-label="Order by"
              value={sort?.by ?? BOARD_ORDER}
              onChange={(by) =>
                set({ sort: by === BOARD_ORDER ? null : { by: by as SortKey, dir: FIRST_DIR[by as SortKey] } })
              }
              options={SORT_CHOICES}
            />
          </DisplayRow>
          {sort && (
            <DisplayRow label="Direction">
              <OptionSelect
                size="sm"
                aria-label="Order direction"
                value={sort.dir}
                onChange={(dir) => set({ sort: { by: sort.by, dir: dir as SortDir } })}
                options={(['asc', 'desc'] as const).map((dir) => ({ value: dir, label: DIR_LABEL[sort.by][dir] }))}
              />
            </DisplayRow>
          )}
          <DisplaySwitch label="Show done and canceled" checked={showClosed} onCheckedChange={onShowClosed} />
        </DisplaySection>
      )}
      <DisplaySection label="Saved views">
        <SavedViews projectId={projectId} filters={view} replace={replace} />
      </DisplaySection>
    </>
  );
}

type SavedView = { _id: Id<'issueViews'>; name: string; view: SavedIssueView };

/** Choose, keep, rename and delete the views that are mine. Nobody else sees them. */
function SavedViews({
  projectId,
  filters,
  replace,
}: {
  projectId: Id<'projects'>;
  filters: IssueView;
  replace: (view: IssueView) => void;
}) {
  const views: SavedView[] | undefined = useQuery(api.issueViews.list, { projectId });
  const save = useMutation(api.issueViews.save);
  const rename = useMutation(api.issueViews.rename);
  const remove = useMutation(api.issueViews.remove);
  const [name, setName] = useState('');
  const [editing, setEditing] = useState<{ id: Id<'issueViews'>; name: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const field = useRef<HTMLInputElement>(null);

  const typed = name.trim();
  const active = views?.find((v) => sameView(v.view, filters));
  const replacing = typed ? views?.find((v) => v.name.toLowerCase() === typed.toLowerCase()) : undefined;
  const nothing = isDefaultView(filters);

  const run = async (work: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await work();
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!typed || nothing || busy) return;
    void run(async () => {
      const saved = await save({ projectId, name: typed, view: filters });
      toast.success(saved.replaced ? `Replaced "${typed}"` : `Saved "${typed}"`);
      setName('');
    });
  };
  const commitRename = () => {
    if (!editing || busy) return;
    const { id, name: next } = editing;
    void run(async () => {
      await rename({ viewId: id, name: next });
      setEditing(null);
    });
  };

  return (
    <div className="flex flex-col gap-1">
      {views && views.length > 0 && (
        <ul className="-mx-1 flex max-h-60 flex-col overflow-y-auto" aria-label="Your saved views">
          {views.map((v) => (
            <li key={v._id} className="group/view flex h-8 items-center gap-1 rounded-md hover:bg-fill-hover">
              {editing?.id === v._id ? (
                <Input
                  ref={field}
                  value={editing.name}
                  maxLength={60}
                  aria-label={`New name for ${v.name}`}
                  className="ml-1 h-7 min-w-0 flex-1"
                  onChange={(e) => setEditing({ id: v._id, name: e.target.value })}
                  onBlur={commitRename}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      e.stopPropagation();
                      setEditing(null);
                    }
                    if (e.key === 'Enter' && !composing(e)) {
                      e.preventDefault();
                      commitRename();
                    }
                  }}
                />
              ) : (
                <Button
                  variant="ghost"
                  size="sm"
                  aria-current={active?._id === v._id}
                  className="min-w-0 flex-1 justify-start font-normal text-foreground hover:bg-transparent"
                  onClick={() => replace(cleanView(v.view))}
                >
                  <Bookmark aria-hidden className="text-faint-foreground" />
                  <span className="truncate">{v.name}</span>
                  {active?._id === v._id && <Check aria-hidden className="ml-auto size-3.5" />}
                </Button>
              )}
              <DropdownMenu>
                <Hint label={`More actions for ${v.name}`}>
                  <DropdownMenuTrigger
                    render={
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        aria-label={`More actions for ${v.name}`}
                        className="mr-0.5"
                      />
                    }
                  >
                    <MoreHorizontal aria-hidden />
                  </DropdownMenuTrigger>
                </Hint>
                <MenuPopup
                  width="sm"
                  // Renaming puts the field in the name's place, and the focus goes there only once the menu is gone.
                  finalFocus={() => field.current ?? true}
                  items={[
                    { id: 'rename', label: 'Rename', onSelect: () => setEditing({ id: v._id, name: v.name }) },
                    {
                      id: 'delete',
                      label: 'Delete',
                      danger: true,
                      onSelect: () => void run(() => remove({ viewId: v._id })),
                    },
                  ]}
                />
              </DropdownMenu>
            </li>
          ))}
        </ul>
      )}
      <form onSubmit={submit} className="flex items-center gap-2">
        <Input
          value={name}
          maxLength={60}
          placeholder={nothing ? 'Set a filter to save a view' : 'Name this view'}
          disabled={nothing}
          aria-label="Name for the view"
          className="h-7 min-w-0 flex-1"
          onChange={(e) => setName(e.target.value)}
        />
        <Button type="submit" variant="secondary" size="sm" disabled={!typed || nothing || busy}>
          {replacing ? 'Replace' : 'Save'}
        </Button>
      </form>
      {replacing && <p className={cn('text-xs text-subtle-foreground')}>Saving replaces “{replacing.name}”</p>}
    </div>
  );
}
