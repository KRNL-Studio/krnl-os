import { isValidElement, useEffect, useMemo, useState, type FormEvent, type ReactElement, type ReactNode } from 'react';
import { Link } from 'react-router';
import { Ellipsis, ListFilter, Search, SlidersHorizontal, TextSearch, type LucideIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Hint } from '@/components/Hint';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Switch } from '@/components/ui/switch';
import { Input } from '@/components/ui/input';
import { SegmentedControl, type SegmentedControlProps } from '@/components/ui/segmented';
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandLabel,
  CommandList,
  CommandLoading,
  CommandMeta,
  CommandStep,
} from '@/components/ui/command';
import { DropdownMenu, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { MenuPopup, MenuSheet, useMenuAsSheet, type MenuItemSpec } from '@/components/ui/context-menu';
import { FilterChip } from '@/components/ui/filter-chip';
import {
  TITLE_FIELD,
  isNegated,
  matchingFields,
  opFor,
  setNegated,
  setText,
  toggleValue,
  toolbarSlots,
  type ActiveFilter,
  type FilterField,
  type FilterValue,
  type TextField,
} from '@/lib/filters';
import { useIsMobile } from '@/hooks/use-mobile';
import { composing, plainKey } from '@/lib/keys';
import type { ShortcutId } from '@/lib/shortcuts';
import { cn } from '@/lib/utils';

/*
 * The header's controls (docs/design/kernel-ui-spec.md 3.5). The rule: a page header shows at most four controls, in
 * this order: Filter, Display, the view switch and one action, plus a "⋯" on record pages. `Toolbar` holds the rule
 * by construction: it has one slot for each and nothing else, and it lays them out in that order. Nine filters do not
 * become nine buttons: they are fields inside the one Filter popover, and each filter that is set is a FilterChip in
 * the chips row under the header (`FilterChips`), which shows only while something is set.
 *
 * Below 768 px, Filter and Display are icon buttons, the action is a 44 px icon button, and the view switch moves into
 * the Display popover. Labels "Filter" and "Display" show from 1024 px up. The toolbar never wraps.
 */

/* ---------- Filter model (pure, in lib/filters.ts) ---------- */

export type { ActiveFilter, FilterField, FilterValue, TextField } from '@/lib/filters';

/** cmdk's filter, on labels only: an item's value is its id, which must never match what is typed. */
function byLabel(_value: string, search: string, keywords?: string[]) {
  const q = search.trim().toLowerCase();
  if (!q) return 1;
  return (keywords ?? []).some((k) => k.toLowerCase().includes(q)) ? 1 : 0;
}

/** A field's values, asked for when the picker opens. Undefined while they come. */
function useValues(field: FilterField | undefined) {
  const [loaded, setLoaded] = useState<{ id: string; values: FilterValue[] } | null>(null);
  useEffect(() => {
    if (!field) return;
    let live = true;
    void Promise.resolve(field.values()).then((values) => live && setLoaded({ id: field.id, values }));
    return () => {
      live = false;
    };
    // The field's id names it: a page that rebuilds its fields each render does not ask again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [field?.id]);
  return field && loaded?.id === field.id ? loaded.values : undefined;
}

/** The labels of every value that is set, by field, for the chips. An id shows as itself until its label comes. */
function useLabels(fields: FilterField[], value: ActiveFilter[]) {
  const [labels, setLabels] = useState<Record<string, Record<string, string>>>({});
  // A field loads its labels again when a chosen value is not among them: the filter menu loads its values afresh,
  // so it can pick a folder or project made since the chips loaded theirs, which then showed as a bare id.
  const missing = (f: ActiveFilter) =>
    f.op !== 'contains' && (!labels[f.field] || f.values.some((id) => !(id in labels[f.field])));
  const wanted = value.filter((f) => fields.some((x) => x.id === f.field) && missing(f)).map((f) => f.field);
  const key = value
    .filter((f) => wanted.includes(f.field))
    .map((f) => `${f.field}:${f.values.join(',')}`)
    .join('\n');
  useEffect(() => {
    let live = true;
    for (const id of wanted) {
      const field = fields.find((f) => f.id === id);
      if (!field) continue;
      void Promise.resolve(field.values()).then(
        (values) => {
          if (!live) return;
          setLabels((l) => ({ ...l, [id]: Object.fromEntries(values.map((v) => [v.id, v.label])) }));
        },
        // The chip keeps the id it has; the next change of filter asks again.
        () => {},
      );
    }
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return labels;
}

/* ---------- Filter popover ---------- */

type FilterMenuProps = {
  fields: FilterField[];
  value: ActiveFilter[];
  onChange: (value: ActiveFilter[]) => void;
  text: TextField | false;
  close: () => void;
  /** Open on this field's values, with no way back to the fields (a chip's value picker). */
  only?: string;
};

/**
 * The cmdk list inside Filter: the fields, then a field's values. Enter or a click on a field opens its values in
 * the same popover, and Backspace in the empty field goes back. Text that matches no field offers a text filter.
 */
function FilterMenu({ fields, value, onChange, text, close, only }: FilterMenuProps) {
  const [fieldId, setFieldId] = useState<string | null>(only ?? null);
  const [query, setQuery] = useState('');
  const field = fields.find((f) => f.id === fieldId);
  const values = useValues(field);
  const set = value.find((f) => f.field === fieldId)?.values ?? [];
  const offerText = !field && text && query.trim() && matchingFields(fields, query).length === 0;

  const open = (id: string) => {
    setFieldId(id);
    setQuery('');
  };

  return (
    <Command filter={byLabel} loop label={field ? `Filter by ${field.label}` : 'Filter'}>
      <CommandInput
        autoFocus
        value={query}
        onValueChange={setQuery}
        placeholder="Filter…"
        lead={field && !only ? <CommandStep>{field.label}</CommandStep> : undefined}
        onKeyDown={(e) => {
          if (e.key === 'Backspace' && !query && field && !only) {
            e.preventDefault();
            setFieldId(null);
          }
        }}
      />
      <CommandList>
        {!field && (
          <>
            {!offerText && <CommandEmpty>No matching field</CommandEmpty>}
            <CommandGroup>
              {fields.map((f) => {
                const count = value.find((a) => a.field === f.id)?.values.length;
                const Icon = f.icon;
                return (
                  <CommandItem key={f.id} value={f.id} keywords={[f.label]} onSelect={() => open(f.id)}>
                    <Icon aria-hidden />
                    <CommandLabel>{f.label}</CommandLabel>
                    {count ? <CommandMeta className="ml-auto tabular-nums">{count}</CommandMeta> : null}
                  </CommandItem>
                );
              })}
            </CommandGroup>
            {offerText && (
              <CommandGroup forceMount>
                <CommandItem
                  forceMount
                  value="__text"
                  onSelect={() => {
                    onChange(setText(value, text.id, query));
                    close();
                  }}
                >
                  <TextSearch aria-hidden />
                  <CommandLabel>
                    {text.label} contains ‘{query.trim()}’
                  </CommandLabel>
                </CommandItem>
              </CommandGroup>
            )}
          </>
        )}
        {field && !values && <CommandLoading label={`Loading ${field.label.toLowerCase()}`} rows={4} />}
        {field && values && (
          <>
            <CommandEmpty>{values.length ? 'No matches' : `No ${field.label.toLowerCase()} to filter by`}</CommandEmpty>
            <CommandGroup>
              {values.map((v) => {
                const Icon = v.icon;
                const on = set.includes(v.id);
                return (
                  <CommandItem
                    key={v.id}
                    value={v.id}
                    keywords={[v.label]}
                    data-checked={on}
                    aria-checked={on}
                    onSelect={() => {
                      onChange(toggleValue(value, field, v.id));
                      setQuery('');
                      if (field.single) close();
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
                  </CommandItem>
                );
              })}
            </CommandGroup>
          </>
        )}
      </CommandList>
    </Command>
  );
}

export type FilterButtonProps = {
  fields: FilterField[];
  value: ActiveFilter[];
  onChange: (value: ActiveFilter[]) => void;
  /** The text filter typing offers, or false for none. Title by default. */
  text?: TextField | false;
  /** `/` opens Filter. On by default; a page with two filters turns it off on one. */
  shortcut?: boolean;
};

/** A count badge (spec 3.15): 16 px, full radius, 11/500 tabular on --fill-selected. */
function Count({ n }: { n: number }) {
  return (
    <span className="grid h-4 min-w-4 place-items-center rounded-full bg-fill-selected px-1 text-2xs font-medium text-muted-foreground tabular-nums">
      {n}
    </span>
  );
}

/** Filter: a 28 px ghost that opens the field list (spec 3.5). `/` opens it with the field focused. */
export function FilterButton({ fields, value, onChange, text = TITLE_FIELD, shortcut = true }: FilterButtonProps) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!shortcut) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== '/' || !plainKey(e)) return;
      e.preventDefault();
      setOpen(true);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [shortcut]);
  const n = value.length;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Hint label="Filter" shortcut="filter.open">
        <PopoverTrigger
          data-slot="filter-button"
          render={<Button variant="ghost" size="sm" aria-label={n ? `Filter, ${n} set` : 'Filter'} />}
        >
          <ListFilter aria-hidden />
          <span className="max-lg:hidden">Filter</span>
          {n > 0 && <Count n={n} />}
        </PopoverTrigger>
      </Hint>
      <PopoverContent align="start" className="w-60 gap-0 overflow-hidden p-0">
        <FilterMenu fields={fields} value={value} onChange={onChange} text={text} close={() => setOpen(false)} />
      </PopoverContent>
    </Popover>
  );
}

/* ---------- Chips row ---------- */

export type FilterChipsProps = {
  fields: FilterField[];
  value: ActiveFilter[];
  onChange: (value: ActiveFilter[]) => void;
  text?: TextField | false;
};

/** "is" or "is not", for a chip's operator segment. */
function OpMenu({ filter, onPick }: { filter: ActiveFilter; onPick: (negated: boolean) => void }) {
  const n = filter.values.length;
  const now = isNegated(filter.op);
  return (
    <Command label="Match" loop>
      <CommandList>
        <CommandGroup>
          {[false, true].map((neg) => (
            <CommandItem
              key={String(neg)}
              value={opFor(n, neg)}
              data-checked={neg === now}
              onSelect={() => onPick(neg)}
            >
              <CommandLabel>{opFor(n, neg)}</CommandLabel>
            </CommandItem>
          ))}
        </CommandGroup>
      </CommandList>
    </Command>
  );
}

/** A text filter's picker: its text in a field; Enter keeps it. */
function TextEdit({ initial, label, onSave }: { initial: string; label: string; onSave: (text: string) => void }) {
  const [draft, setDraft] = useState(initial);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    onSave(draft);
  };
  return (
    <form onSubmit={submit} className="p-2">
      <Input
        autoFocus
        aria-label={`${label} contains`}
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
 * The chips row's content: one FilterChip per filter that is set, then "Clear". It renders nothing with no filter,
 * so a header passes `chips={<FilterChips … />}` only while `value.length` is above 0.
 */
export function FilterChips({ fields, value, onChange, text = TITLE_FIELD }: FilterChipsProps) {
  const labels = useLabels(fields, value);
  if (!value.length) return null;
  return (
    <div data-slot="filter-chips" className="no-scrollbar flex min-w-0 items-center gap-1.5 overflow-x-auto">
      {value.map((f) => {
        const field = fields.find((x) => x.id === f.field);
        const isText = f.op === 'contains';
        const name = field?.label ?? (text && text.id === f.field ? text.label : f.field);
        const shown = isText ? f.values : f.values.map((id) => labels[f.field]?.[id] ?? id);
        return (
          <FilterChip
            key={f.field}
            field={name}
            op={f.op}
            values={shown}
            pickers={{
              op: isText
                ? undefined
                : (close) => (
                    <OpMenu
                      filter={f}
                      onPick={(neg) => {
                        onChange(setNegated(value, f.field, neg));
                        close();
                      }}
                    />
                  ),
              value: isText
                ? (close) => (
                    <TextEdit
                      initial={f.values[0] ?? ''}
                      label={name}
                      onSave={(t) => {
                        onChange(setText(value, f.field, t));
                        close();
                      }}
                    />
                  )
                : field
                  ? (close) => (
                      <FilterMenu
                        fields={fields}
                        value={value}
                        onChange={onChange}
                        text={false}
                        close={close}
                        only={field.id}
                      />
                    )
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

/* ---------- Display ---------- */

export type DisplayButtonProps = {
  children?: ReactNode;
  /** The view switch, shown at the top of the popover. Toolbar puts it here on a phone. */
  view?: SegmentedControlProps<string>;
};

/** Display: a 28 px ghost that opens a 280 px popover of grouping, sorting, what to show and saved views. */
export function DisplayButton({ children, view }: DisplayButtonProps) {
  return (
    <Popover>
      <Hint label="Display">
        <PopoverTrigger data-slot="display-button" render={<Button variant="ghost" size="sm" aria-label="Display" />}>
          <SlidersHorizontal aria-hidden />
          <span className="max-lg:hidden">Display</span>
        </PopoverTrigger>
      </Hint>
      <PopoverContent align="end" className="w-70 gap-0 p-0 max-md:w-80" aria-label="Display">
        {view && (
          <DisplaySection>
            {/* Words, not icons: a full-width switch has room for them, and "Work queue" reads where an icon would not. */}
            <SegmentedControl
              {...view}
              items={view.items.map(({ value, label }) => ({ value, label }))}
              iconOnly={false}
              block
            />
          </DisplaySection>
        )}
        {children}
      </PopoverContent>
    </Popover>
  );
}

/** A group in the Display popover, with an optional label; a hairline parts it from the one before. */
export function DisplaySection({ label, children }: { label?: string; children: ReactNode }) {
  return (
    <div data-slot="display-section" className="flex flex-col gap-1 border-t border-border p-3 first:border-t-0">
      {label && <p className="flex h-6 items-center type-label">{label}</p>}
      {children}
    </div>
  );
}

/** A labelled control in the Display popover: the label in text-2 at the left, the control (a small OptionSelect) right. */
export function DisplayRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div data-slot="display-row" className="flex min-h-8 items-center justify-between gap-3">
      <span className="min-w-0 truncate text-sm text-muted-foreground">{label}</span>
      <div className="flex shrink-0 items-center">{children}</div>
    </div>
  );
}

/** An on or off choice in the Display popover ("Show done and canceled"). The whole row toggles it. */
export function DisplaySwitch({
  label,
  checked,
  onCheckedChange,
}: {
  label: string;
  checked: boolean;
  onCheckedChange: (v: boolean) => void;
}) {
  return (
    <label
      data-slot="display-row"
      className="flex min-h-8 items-center justify-between gap-3 text-sm text-muted-foreground"
    >
      <span className="min-w-0 truncate">{label}</span>
      <Switch checked={checked} onCheckedChange={onCheckedChange} />
    </label>
  );
}

/* ---------- Toolbar ---------- */

/** The one action: a creation action ("New issue") or the page's main act ("Mark all done"). */
export type ToolbarAction = {
  label: string;
  icon: LucideIcon;
  shortcut?: ShortcutId;
  onClick?: () => void;
  href?: string;
  /** It opens a dialog: said to a screen reader, as a labelled button says it. */
  haspopup?: 'dialog';
};

type ToolbarBase = {
  filter?: FilterButtonProps;
  /** What the Display popover holds: DisplaySection, DisplayRow, DisplaySwitch. */
  display?: ReactNode;
  /** The one action, as data, or one element when it needs its own (a "New" with a menu). */
  action?: ToolbarAction | ReactElement;
  /** A "⋯" menu. Record pages only. */
  more?: MenuItemSpec[];
};

/** A search icon, for a database: in place of a view switch, since its views are tabs. */
export type ToolbarSearch = { label?: string; onOpen: () => void };

export type ToolbarProps<V extends string = string> = ToolbarBase &
  ({ view?: SegmentedControlProps<V>; search?: never } | { search: ToolbarSearch; view?: never });

function Action({ action }: { action: ToolbarAction }) {
  const Icon = action.icon;
  const button = (
    <Button
      variant="ghost"
      size="sm"
      aria-label={action.label}
      aria-haspopup={action.haspopup}
      data-slot="toolbar-action"
      onClick={action.onClick}
      render={action.href ? <Link to={action.href} /> : undefined}
    >
      <Icon aria-hidden />
      <span className="max-md:hidden">{action.label}</span>
    </Button>
  );
  return (
    <Hint label={action.label} shortcut={action.shortcut}>
      {button}
    </Hint>
  );
}

function More({ items }: { items: MenuItemSpec[] }) {
  const asSheet = useMenuAsSheet(items);
  const [sheet, setSheet] = useState(false);
  const trigger = (
    <Button
      variant="ghost"
      size="icon-sm"
      aria-label="More actions"
      onClick={asSheet ? () => setSheet(true) : undefined}
    >
      <Ellipsis aria-hidden />
    </Button>
  );
  if (asSheet)
    return (
      <>
        <Hint label="More actions">{trigger}</Hint>
        <MenuSheet items={items} open={sheet} onOpenChange={setSheet} />
      </>
    );
  return (
    <DropdownMenu>
      <Hint label="More actions">
        <DropdownMenuTrigger render={trigger} />
      </Hint>
      <MenuPopup items={items} />
    </DropdownMenu>
  );
}

/**
 * A page header's controls (spec 3.5): Filter, Display, the view switch (or a database's search), one action and a
 * record page's "⋯", in that order and nothing else. Pass it as the PageHeader's `actions`, and `FilterChips` as its
 * `chips` while a filter is set.
 */
export function Toolbar<V extends string = string>(props: ToolbarProps<V>) {
  const phone = useIsMobile();
  const { filter, display, view, search, action, more } = props;
  const slots = useMemo(() => toolbarSlots(props, phone), [props, phone]);
  return (
    <div data-slot="toolbar" data-count={slots.length} className="flex shrink-0 flex-nowrap items-center gap-1">
      {filter && <FilterButton {...filter} />}
      {slots.includes('display') && (
        <DisplayButton view={phone ? (view as SegmentedControlProps<string> | undefined) : undefined}>
          {display}
        </DisplayButton>
      )}
      {search && (
        <Hint label={search.label ?? 'Search'}>
          <Button variant="ghost" size="icon-sm" aria-label={search.label ?? 'Search'} onClick={search.onOpen}>
            <Search aria-hidden />
          </Button>
        </Hint>
      )}
      {view && !phone && <SegmentedControl {...view} className={cn('mx-1', view.className)} />}
      {action && (isValidElement(action) ? action : <Action action={action} />)}
      {more?.length ? <More items={more} /> : null}
    </div>
  );
}
