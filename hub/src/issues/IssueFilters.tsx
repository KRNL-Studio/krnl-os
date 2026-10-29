import { useState, type FormEvent, type ReactNode } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { ArrowUpDown, Bookmark, Check, ChevronDown, Clock, ListFilter, MapPin, Pencil, Trash2, X } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Sheet, SheetContent, SheetFooter, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { NativeSelect } from '@/components/NativeSelect';
import { FolderFilter } from '@/folders/FolderUI';
import type { FolderTree } from '@/folders/model';
import { errorText } from '@/lib/errors';
import { composing } from '@/lib/keys';
import { cn } from '@/lib/utils';
import {
  FIRST_DIR,
  NOT_DONE,
  SORT_KEYS,
  filterCount,
  cleanView,
  isDefaultView,
  sameView,
  type IssueStatus,
  type IssueView,
  type SavedIssueView,
  type SortDir,
  type SortKey,
  type Who,
} from '../../shared/issueView';
import { PRIORITIES, PriorityIcon, STATUS, STATUSES, StatusIcon } from './meta';

type Patch = (patch: Partial<IssueView>) => void;
/** A label that can be filtered by, with how many issues carry it (not known for one only the address names). */
export type LabelChoice = { label: string; count?: number };

/** What the filter controls need from the page. */
export type FilterProps = {
  projectId: Id<'projects'>;
  filters: IssueView;
  set: Patch;
  replace: (view: IssueView) => void;
  clearFilters: () => void;
  labels: LabelChoice[];
  tree: FolderTree;
};

const ACTIVE = 'border-primary/40 bg-primary/10 text-primary';

const WHO_CHOICES: { value: Who; label: string }[] = [
  { value: 'all', label: 'Everyone' },
  { value: 'me', label: 'Assigned to me' },
  { value: 'agents', label: 'Assigned to agents' },
  { value: 'none', label: 'Unassigned' },
];
/** The icons name their status or priority; beside the words they would be read out twice. */
const Decor = ({ children }: { children: ReactNode }) => (
  <span aria-hidden className="contents">
    {children}
  </span>
);
const STATUS_CHOICES: Choice<IssueStatus>[] = STATUSES.map((s) => ({
  value: s,
  label: STATUS[s].label,
  icon: (
    <Decor>
      <StatusIcon status={s} />
    </Decor>
  ),
}));
const PRIORITY_CHOICES: Choice<number>[] = PRIORITIES.map((p) => ({
  value: p.value,
  label: p.label,
  icon: (
    <Decor>
      <PriorityIcon priority={p.value} />
    </Decor>
  ),
}));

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
  { value: BOARD_ORDER, label: 'Board order' },
  ...SORT_KEYS.map((k) => ({ value: k, label: SORT_LABEL[k] })),
];

/* ------------------------------------------------------------- choosing several */

type Choice<T> = { value: T; label: string; icon?: ReactNode; count?: number };
/** A quick choice that stands for several values at once ("Not done"). */
type Quick<T> = { label: string; values: readonly T[] };

const has = <T,>(list: readonly T[], value: T) => list.includes(value);
const toggled = <T,>(list: readonly T[], value: T, on: boolean) =>
  on ? [...list.filter((x) => x !== value), value] : list.filter((x) => x !== value);
const sameSet = <T,>(a: readonly T[], b: readonly T[]) => a.length === b.length && a.every((x) => b.includes(x));

/** A short phrase for what is chosen: the one choice, the quick choice, or how many. */
function summaryOf<T>(choices: readonly Choice<T>[], selected: readonly T[], quick?: Quick<T>) {
  if (!selected.length) return '';
  if (quick && sameSet(selected, quick.values)) return quick.label;
  if (selected.length === 1) return choices.find((c) => c.value === selected[0])?.label ?? '1 chosen';
  return `${selected.length} chosen`;
}

/** A button that opens a menu of checkboxes; the menu stays open while several are ticked. */
function MultiFilter<T extends string | number>({
  name,
  choices,
  selected,
  onChange,
  quick,
  empty,
}: {
  name: string;
  choices: Choice<T>[];
  selected: readonly T[];
  onChange: (next: T[]) => void;
  quick?: Quick<T>;
  empty?: string;
}) {
  const summary = summaryOf(choices, selected, quick);
  const quickOn = !!quick && sameSet(selected, quick.values);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button variant="outline" className={cn(selected.length > 0 && ACTIVE)} />}>
        {name}
        {summary && <span className="max-w-28 truncate font-normal">{summary}</span>}
        <ChevronDown className="text-muted-foreground" aria-hidden />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-h-80 w-56">
        {quick && (
          <>
            <DropdownMenuCheckboxItem checked={quickOn} onCheckedChange={(on) => onChange(on ? [...quick.values] : [])}>
              {quick.label}
            </DropdownMenuCheckboxItem>
            <DropdownMenuSeparator />
          </>
        )}
        {choices.map((c) => (
          <DropdownMenuCheckboxItem
            key={String(c.value)}
            checked={has(selected, c.value)}
            onCheckedChange={(on) => onChange(toggled(selected, c.value, on))}
          >
            {c.icon}
            <span className="truncate">{c.label}</span>
            {c.count !== undefined && (
              <span className="ml-auto text-xs text-muted-foreground tabular-nums">{c.count}</span>
            )}
          </DropdownMenuCheckboxItem>
        ))}
        {!choices.length && <p className="px-2 py-1.5 text-xs text-muted-foreground">{empty}</p>}
        {selected.length > 0 && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={() => onChange([])}>Clear {name.toLowerCase()}</DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The same choices as checkboxes on the page, for the phone's sheet. */
function CheckGroup<T extends string | number>({
  name,
  choices,
  selected,
  onChange,
  quick,
  empty,
}: {
  name: string;
  choices: Choice<T>[];
  selected: readonly T[];
  onChange: (next: T[]) => void;
  quick?: Quick<T>;
  empty?: string;
}) {
  const row = (
    key: string,
    label: string,
    checked: boolean,
    onCheck: (on: boolean) => void,
    icon?: ReactNode,
    count?: number,
  ) => (
    <label key={key} className="flex min-h-11 min-w-0 items-center gap-2.5 text-base">
      <Checkbox checked={checked} onCheckedChange={onCheck} />
      {icon}
      <span className="truncate">{label}</span>
      {count !== undefined && <span className="ml-auto pr-1 text-xs text-muted-foreground tabular-nums">{count}</span>}
    </label>
  );
  return (
    <fieldset className="flex min-w-0 flex-col">
      <legend className="mb-1 text-xs font-medium text-muted-foreground">{name}</legend>
      {quick &&
        row('quick', quick.label, sameSet(selected, quick.values), (on) => onChange(on ? [...quick.values] : []))}
      <div className="grid grid-cols-2 gap-x-4">
        {choices.map((c) =>
          row(
            String(c.value),
            c.label,
            has(selected, c.value),
            (on) => onChange(toggled(selected, c.value, on)),
            c.icon,
            c.count,
          ),
        )}
      </div>
      {!choices.length && <p className="text-xs text-muted-foreground">{empty}</p>}
    </fieldset>
  );
}

/** The labels in use, and any the address names that nothing carries (so they can still be switched off). */
function labelChoices(labels: LabelChoice[], selected: readonly string[]): Choice<string>[] {
  const known = new Set(labels.map((l) => l.label));
  const all: LabelChoice[] = [...labels, ...selected.filter((l) => !known.has(l)).map((label) => ({ label }))];
  return all.map((l) => ({ value: l.label, label: l.label, count: l.count }));
}

/* ------------------------------------------------------------------ sort */

function SortMenu({ filters, set }: Pick<FilterProps, 'filters' | 'set'>) {
  const { sort } = filters;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="outline"
            className={cn(sort && ACTIVE)}
            aria-label={sort ? `Sort: ${SORT_LABEL[sort.by]}, ${DIR_LABEL[sort.by][sort.dir]}` : 'Sort'}
          />
        }
      >
        <ArrowUpDown aria-hidden />
        {sort ? SORT_LABEL[sort.by] : 'Sort'}
        <ChevronDown className="text-muted-foreground" aria-hidden />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-48">
        <DropdownMenuRadioGroup
          value={sort?.by ?? BOARD_ORDER}
          onValueChange={(by) =>
            set({ sort: by === BOARD_ORDER ? null : { by: by as SortKey, dir: FIRST_DIR[by as SortKey] } })
          }
        >
          {SORT_CHOICES.map((c) => (
            <DropdownMenuRadioItem key={c.value} value={c.value}>
              {c.label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        {sort && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuRadioGroup
              value={sort.dir}
              onValueChange={(dir) => set({ sort: { by: sort.by, dir: dir as SortDir } })}
            >
              {(['asc', 'desc'] as const).map((dir) => (
                <DropdownMenuRadioItem key={dir} value={dir}>
                  {DIR_LABEL[sort.by][dir]}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The sort as two plain selects, for the sheet. */
function SortFields({ filters, set }: Pick<FilterProps, 'filters' | 'set'>) {
  const { sort } = filters;
  return (
    <div className="flex gap-2">
      <NativeSelect
        className="min-w-0 flex-1"
        aria-label="Sort by"
        value={sort?.by ?? BOARD_ORDER}
        onChange={(by) =>
          set({ sort: by === BOARD_ORDER ? null : { by: by as SortKey, dir: FIRST_DIR[by as SortKey] } })
        }
        options={SORT_CHOICES}
      />
      {sort && (
        <NativeSelect
          className="min-w-0 flex-1"
          aria-label="Sort order"
          value={sort.dir}
          onChange={(dir) => set({ sort: { by: sort.by, dir: dir as SortDir } })}
          options={(['asc', 'desc'] as const).map((dir) => ({ value: dir, label: DIR_LABEL[sort.by][dir] }))}
        />
      )}
    </div>
  );
}

/* ----------------------------------------------------------- saved views */

type SavedView = { _id: Id<'issueViews'>; name: string; view: SavedIssueView };

/** The caller's own views of a project, newest state first from the server; undefined while loading. */
function useSavedViews(projectId: Id<'projects'>): SavedView[] | undefined {
  return useQuery(api.issueViews.list, { projectId });
}

/** Choose, keep, rename and delete the views that are mine. Nobody else sees them. */
function SavedViews({
  projectId,
  filters,
  replace,
  views,
  onApplied,
}: Pick<FilterProps, 'projectId' | 'filters' | 'replace'> & {
  views: SavedView[] | undefined;
  onApplied?: () => void;
}) {
  const save = useMutation(api.issueViews.save);
  const rename = useMutation(api.issueViews.rename);
  const remove = useMutation(api.issueViews.remove);
  const [name, setName] = useState('');
  const [editing, setEditing] = useState<{ id: Id<'issueViews'>; name: string } | null>(null);
  const [deleting, setDeleting] = useState<Id<'issueViews'> | null>(null);
  const [busy, setBusy] = useState(false);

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
    <div className="flex flex-col gap-2">
      {views === undefined ? (
        <p className="px-2 text-xs text-muted-foreground">Loading…</p>
      ) : views.length === 0 ? (
        <p className="px-2 text-xs text-muted-foreground">No saved views yet. Only you can see the ones you save.</p>
      ) : (
        <ul className="flex max-h-60 flex-col overflow-y-auto" aria-label="Your saved views">
          {views.map((v) => (
            <li key={v._id} className="flex items-center gap-1">
              {editing?.id === v._id ? (
                <Input
                  autoFocus
                  value={editing.name}
                  maxLength={60}
                  aria-label={`New name for ${v.name}`}
                  className="h-8 min-w-0 flex-1"
                  onChange={(e) => setEditing({ id: v._id, name: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !composing(e)) {
                      e.preventDefault();
                      commitRename();
                    }
                  }}
                />
              ) : deleting === v._id ? (
                <span className="flex min-w-0 flex-1 items-center gap-1 px-2 text-base">
                  <span className="truncate">Delete "{v.name}"?</span>
                </span>
              ) : (
                <button
                  type="button"
                  aria-current={active?._id === v._id}
                  className={cn(
                    'flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-left text-base hover:bg-muted',
                    active?._id === v._id && 'bg-accent',
                  )}
                  onClick={() => {
                    replace(cleanView(v.view));
                    onApplied?.();
                  }}
                >
                  <span className="truncate">{v.name}</span>
                  {active?._id === v._id && <Check className="ml-auto size-4 shrink-0" aria-hidden />}
                </button>
              )}
              {editing?.id === v._id ? (
                <>
                  <Button size="sm" disabled={busy || !editing.name.trim()} onClick={commitRename}>
                    Rename
                  </Button>
                  <Button variant="ghost" size="icon-sm" aria-label="Cancel rename" onClick={() => setEditing(null)}>
                    <X />
                  </Button>
                </>
              ) : deleting === v._id ? (
                <>
                  <Button
                    variant="destructive"
                    size="sm"
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        await remove({ viewId: v._id });
                        setDeleting(null);
                      })
                    }
                  >
                    Delete
                  </Button>
                  <Button variant="ghost" size="sm" onClick={() => setDeleting(null)}>
                    Keep
                  </Button>
                </>
              ) : (
                <>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`Rename ${v.name}`}
                    onClick={() => setEditing({ id: v._id, name: v.name })}
                  >
                    <Pencil />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`Delete ${v.name}`}
                    onClick={() => setDeleting(v._id)}
                  >
                    <Trash2 />
                  </Button>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
      <form onSubmit={submit} className="flex flex-col gap-1.5 border-t border-border/70 pt-2">
        <div className="flex gap-2">
          <Input
            value={name}
            maxLength={60}
            placeholder="Name this view"
            aria-label="Name for the view"
            className="h-8 min-w-0 flex-1"
            onChange={(e) => setName(e.target.value)}
          />
          <Button type="submit" variant="outline" disabled={!typed || nothing || busy}>
            {replacing ? 'Replace' : 'Save'}
          </Button>
        </div>
        <p className="px-0.5 text-xs text-muted-foreground">
          {nothing
            ? 'Choose a filter or a sort first, then name the view to keep it.'
            : replacing
              ? `You already have "${replacing.name}". Saving replaces it.`
              : 'Keeps the filters and sort you have now.'}
        </p>
      </form>
    </div>
  );
}

function ViewsMenu({ projectId, filters, replace }: Pick<FilterProps, 'projectId' | 'filters' | 'replace'>) {
  const views = useSavedViews(projectId);
  const [open, setOpen] = useState(false);
  const active = views?.find((v) => sameView(v.view, filters));
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            variant="outline"
            className={cn(active && ACTIVE)}
            aria-label={active ? `Views: ${active.name}` : 'Views'}
          />
        }
      >
        <Bookmark aria-hidden />
        <span className="max-w-32 truncate">{active ? active.name : 'Views'}</span>
        <ChevronDown className="text-muted-foreground" aria-hidden />
      </PopoverTrigger>
      <PopoverContent align="start" className="w-80">
        <SavedViews
          projectId={projectId}
          filters={filters}
          replace={replace}
          views={views}
          onApplied={() => setOpen(false)}
        />
      </PopoverContent>
    </Popover>
  );
}

/* --------------------------------------------------------------- the bar */

function PinsToggle({ on, onChange, labelled }: { on: boolean; onChange: (on: boolean) => void; labelled?: boolean }) {
  return (
    <Button
      variant="outline"
      className={cn('issue-pin-filter', on && ACTIVE)}
      aria-pressed={on}
      title="Only issues pinned in dev mode"
      onClick={() => onChange(!on)}
    >
      <MapPin aria-hidden /> <span className={cn(!labelled && 'max-md:sr-only')}>Pins</span>
    </Button>
  );
}

function StaleToggle({ on, onChange, labelled }: { on: boolean; onChange: (on: boolean) => void; labelled?: boolean }) {
  return (
    <Button
      variant="outline"
      className={cn('issue-stale-filter', on && ACTIVE)}
      aria-pressed={on}
      title="In review, or in progress with no activity, for more than 3 days"
      onClick={() => onChange(!on)}
    >
      <Clock aria-hidden /> <span className={cn(!labelled && 'max-md:sr-only')}>Stale</span>
    </Button>
  );
}

/** Everything that narrows or orders the list, on a wide screen. Goes inside the page's filter row. */
export function FilterBar(p: FilterProps & { sortable: boolean }) {
  const { filters: f, set } = p;
  return (
    <>
      <NativeSelect
        className="issue-assignee-filter"
        aria-label="Assignee filter"
        value={f.who}
        onChange={(who) => set({ who: who as Who })}
        options={WHO_CHOICES}
      />
      <FolderFilter tree={p.tree} value={f.folder} onChange={(folder) => set({ folder })} />
      <PinsToggle on={f.pins} onChange={(pins) => set({ pins })} />
      <StaleToggle on={f.stale} onChange={(stale) => set({ stale })} />
      <MultiFilter
        name="Status"
        choices={STATUS_CHOICES}
        selected={f.statuses}
        onChange={(statuses) => set({ statuses })}
        quick={{ label: 'Not done', values: NOT_DONE }}
      />
      <MultiFilter
        name="Priority"
        choices={PRIORITY_CHOICES}
        selected={f.priorities}
        onChange={(priorities) => set({ priorities })}
      />
      <MultiFilter
        name="Label"
        choices={labelChoices(p.labels, f.labels)}
        selected={f.labels}
        onChange={(labels) => set({ labels })}
        empty="No issue has a label yet."
      />
      {p.sortable && <SortMenu filters={f} set={set} />}
      <ViewsMenu projectId={p.projectId} filters={f} replace={p.replace} />
      {filterCount(f) > 0 && (
        <Button variant="ghost" onClick={p.clearFilters}>
          <X aria-hidden /> Clear
        </Button>
      )}
    </>
  );
}

/** The one Filter button of a phone, and the sheet it opens with every filter, the sort and the saved views. */
export function FilterSheet(p: FilterProps & { sortable: boolean; shown: number }) {
  const { filters: f } = p;
  const [open, setOpen] = useState(false);
  const count = filterCount(f) + (f.sort ? 1 : 0);
  return (
    <>
      <Button
        variant="outline"
        aria-haspopup="dialog"
        aria-label={count ? `Filter, ${count} on` : 'Filter'}
        className={cn('issue-filter-button', count > 0 && ACTIVE)}
        onClick={() => setOpen(true)}
      >
        <ListFilter aria-hidden /> Filter
        {count > 0 && <span className="rounded-full bg-primary/15 px-1.5 text-xs tabular-nums">{count}</span>}
      </Button>
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent side="bottom" className="properties-sheet issue-filter-sheet">
          <SheetHeader className="p-0 pr-10 pb-3">
            <SheetTitle>Filter and sort</SheetTitle>
          </SheetHeader>
          <FilterSheetBody {...p} />
          <SheetFooter className="mt-0 flex-row gap-2 p-0">
            <Button variant="outline" disabled={filterCount(f) === 0} onClick={p.clearFilters}>
              Clear
            </Button>
            <Button className="flex-1" onClick={() => setOpen(false)}>
              Show {p.shown.toLocaleString()} {p.shown === 1 ? 'issue' : 'issues'}
            </Button>
          </SheetFooter>
        </SheetContent>
      </Sheet>
    </>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      {children}
    </div>
  );
}

function FilterSheetBody(p: FilterProps & { sortable: boolean }) {
  const { filters: f, set } = p;
  // Only asked while the sheet is open.
  const views = useSavedViews(p.projectId);
  return (
    <div className="issue-filter-body flex flex-col gap-4">
      <Field label="Assignee">
        <NativeSelect
          aria-label="Assignee filter"
          value={f.who}
          onChange={(who) => set({ who: who as Who })}
          options={WHO_CHOICES}
        />
      </Field>
      {p.tree.folders.length > 0 && (
        <Field label="Folder">
          <FolderFilter tree={p.tree} value={f.folder} onChange={(folder) => set({ folder })} />
        </Field>
      )}
      <div className="flex flex-wrap gap-2">
        <PinsToggle labelled on={f.pins} onChange={(pins) => set({ pins })} />
        <StaleToggle labelled on={f.stale} onChange={(stale) => set({ stale })} />
      </div>
      <CheckGroup
        name="Status"
        choices={STATUS_CHOICES}
        selected={f.statuses}
        onChange={(statuses) => set({ statuses })}
        quick={{ label: 'Not done', values: NOT_DONE }}
      />
      <CheckGroup
        name="Priority"
        choices={PRIORITY_CHOICES}
        selected={f.priorities}
        onChange={(priorities) => set({ priorities })}
      />
      <CheckGroup
        name="Label"
        choices={labelChoices(p.labels, f.labels)}
        selected={f.labels}
        onChange={(labels) => set({ labels })}
        empty="No issue has a label yet."
      />
      {p.sortable && (
        <Field label="Sort">
          <SortFields filters={f} set={set} />
        </Field>
      )}
      <Field label="Saved views">
        <SavedViews projectId={p.projectId} filters={f} replace={p.replace} views={views} />
      </Field>
    </div>
  );
}
