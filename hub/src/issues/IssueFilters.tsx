import { useMemo, useState, type FormEvent } from 'react';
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
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Hint } from '@/components/Hint';
import { FilterChip } from '@/components/ui/filter-chip';
import { DisplayRow, DisplaySection, DisplaySwitch } from '@/components/ui/toolbar';
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandLabel,
  CommandList,
} from '@/components/ui/command';
import { DropdownMenu, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { MenuPopup } from '@/components/ui/context-menu';
import { OptionSelect } from '@/components/OptionSelect';
import type { FolderTree } from '@/folders/model';
import { errorText } from '@/lib/errors';
import { composing } from '@/lib/keys';
import { setNegated, setText, setValues, type ActiveFilter, type FilterField, type FilterValue } from '@/lib/filters';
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
import { PRIORITIES, PriorityIcon, STATUS, STATUSES, StatusIcon } from './meta';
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
        values: () => STATUSES.map((s) => ({ id: s, label: STATUS[s].label, glyph: <StatusIcon status={s} /> })),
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
    return fields;
    // The tree and labels are named by their contents, so a fresh array each render does not rebuild the fields.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tree, labelKey]);
}

/** One field's values as a list to tick, in a chip's popover. */
function ValuePicker({
  field,
  value,
  onChange,
  close,
}: {
  field: FilterField;
  value: ActiveFilter[];
  onChange: (v: ActiveFilter[]) => void;
  close: () => void;
}) {
  const [values] = useState(() => field.values() as FilterValue[]);
  const set = value.find((f) => f.field === field.id)?.values ?? [];
  return (
    <Command loop label={`Filter by ${field.label}`}>
      <CommandInput autoFocus placeholder={`${field.label}…`} />
      <CommandList>
        <CommandEmpty>No matches</CommandEmpty>
        <CommandGroup>
          {values.map((v) => {
            const on = set.includes(v.id);
            const Icon = v.icon;
            return (
              <CommandItem
                key={v.id}
                value={`${v.label} ${v.id}`}
                data-checked={on}
                aria-checked={on}
                onSelect={() => {
                  if (field.single) {
                    onChange(setValues(value, field.id, [v.id]));
                    close();
                  } else onChange(setValues(value, field.id, on ? set.filter((x) => x !== v.id) : [...set, v.id]));
                }}
              >
                {v.glyph ? (
                  <span aria-hidden className="grid size-4 shrink-0 place-items-center">
                    {v.glyph}
                  </span>
                ) : Icon ? (
                  <Icon aria-hidden />
                ) : null}
                <CommandLabel>{v.label}</CommandLabel>
                {on && <Check aria-hidden className="ml-auto size-3.5" />}
              </CommandItem>
            );
          })}
        </CommandGroup>
      </CommandList>
    </Command>
  );
}

function OpPicker({ filter, onPick }: { filter: ActiveFilter; onPick: (negated: boolean) => void }) {
  const n = filter.values.length;
  const now = filter.op === 'is not' || filter.op === 'is none of';
  return (
    <Command label="Match" loop>
      <CommandList>
        <CommandGroup>
          {[false, true].map((neg) => {
            const label = neg ? (n > 1 ? 'is none of' : 'is not') : n > 1 ? 'is any of' : 'is';
            return (
              <CommandItem key={label} value={label} data-checked={neg === now} onSelect={() => onPick(neg)}>
                <CommandLabel>{label}</CommandLabel>
                {neg === now && <Check aria-hidden className="ml-auto size-3.5" />}
              </CommandItem>
            );
          })}
        </CommandGroup>
      </CommandList>
    </Command>
  );
}

function TextPicker({ initial, onSave }: { initial: string; onSave: (text: string) => void }) {
  const [draft, setDraft] = useState(initial);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    onSave(draft);
  };
  return (
    <form onSubmit={submit} className="p-2">
      <Input
        autoFocus
        aria-label="Title contains"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && composing(e)) e.preventDefault();
        }}
      />
    </form>
  );
}

/**
 * The chips row under the header (spec 3.5, 3.6): one FilterChip per filter, then Clear. Status and priority can say
 * "is not"; the other fields hold one choice, so their operator is fixed.
 */
export function IssueChips({
  fields,
  value,
  onChange,
}: {
  fields: FilterField[];
  value: ActiveFilter[];
  onChange: (v: ActiveFilter[]) => void;
}) {
  const labels = useMemo(() => {
    const out: Record<string, Record<string, string>> = {};
    for (const f of fields) out[f.id] = Object.fromEntries((f.values() as FilterValue[]).map((v) => [v.id, v.label]));
    return out;
  }, [fields]);
  if (!value.length) return null;
  return (
    <div data-slot="filter-chips" className="no-scrollbar flex min-w-0 items-center gap-1.5 overflow-x-auto">
      {value.map((f) => {
        const field = fields.find((x) => x.id === f.field);
        const text = f.op === 'contains';
        const name = field?.label ?? (text ? 'Title' : f.field);
        return (
          <FilterChip
            key={f.field}
            field={name}
            op={f.op}
            values={text ? f.values : f.values.map((id) => labels[f.field]?.[id] ?? id)}
            pickers={{
              op: NEGATABLE.has(f.field)
                ? (close) => (
                    <OpPicker
                      filter={f}
                      onPick={(neg) => {
                        onChange(setNegated(value, f.field, neg));
                        close();
                      }}
                    />
                  )
                : undefined,
              value: text
                ? (close) => (
                    <TextPicker
                      initial={f.values[0] ?? ''}
                      onSave={(t) => {
                        onChange(setText(value, f.field, t));
                        close();
                      }}
                    />
                  )
                : field
                  ? (close) => <ValuePicker field={field} value={value} onChange={onChange} close={close} />
                  : undefined,
            }}
            onRemove={() => onChange(value.filter((x) => x.field !== f.field))}
          />
        );
      })}
      <Button variant="ghost" size="xs" className="shrink-0" onClick={() => onChange([])}>
        Clear
      </Button>
    </div>
  );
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
          {views.map((v) =>
            editing?.id === v._id ? (
              <li key={v._id} className="flex h-8 items-center px-1">
                <Input
                  autoFocus
                  value={editing.name}
                  maxLength={60}
                  aria-label={`New name for ${v.name}`}
                  className="h-7"
                  onChange={(e) => setEditing({ id: v._id, name: e.target.value })}
                  onBlur={commitRename}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') setEditing(null);
                    if (e.key === 'Enter' && !composing(e)) {
                      e.preventDefault();
                      commitRename();
                    }
                  }}
                />
              </li>
            ) : (
              <li key={v._id} className="group/view flex h-8 items-center gap-1 rounded-md hover:bg-fill-hover">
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
            ),
          )}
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
