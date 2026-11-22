import { useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowDownWideNarrow,
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Columns3,
  Eye,
  EyeOff,
  Group,
  ListFilter,
  MoreHorizontal,
  Plus,
  Search,
  Settings2,
  X,
} from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuCheckboxItem,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from '@/components/ui/dropdown-menu';
import { Badge } from '@/components/ui/badge';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { DateField } from '@/components/DateField';
import {
  completeCondition,
  kindOf,
  maxFilterDays,
  needsValue,
  textFor,
  textTypes,
  valueFromText,
  asSet,
  leafRefs,
  removeAt,
  type FilterSet,
  type Leaf,
} from './filterRules';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from '@/components/ui/sheet';
import { useIsMobile } from '@/hooks/use-mobile';
import { OptionSelect, type SelectOption } from '@/components/OptionSelect';
import { totalLabel } from './presentation';
import { plural } from '@/lib/selection';
import {
  resultType,
  type CellValue,
  type Filter,
  type Property,
  type Sort,
  type ViewConfig,
  type ViewType,
} from '../../shared/databases';

type Member = { id: string; name: string };

/** A small menu that looks like a select: the current value on the button, the options in a menu. */
function ChoiceMenu({
  label,
  value,
  choices,
  onChange,
  placeholder = 'Choose',
  disabled,
  className = '',
}: {
  label: string;
  value: string;
  choices: SelectOption[];
  onChange: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
  className?: string;
}) {
  const current = choices.find((c) => c.value === value);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={<Button variant="outline" size="sm" className={`db-choice ${className}`} disabled={disabled} />}
        aria-label={label}
        title={label}
      >
        <span className={`min-w-0 truncate ${current ? '' : 'text-muted-foreground'}`}>
          {current ? current.label : placeholder}
        </span>
        <ChevronDown aria-hidden />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-h-72 min-w-44 overflow-y-auto">
        {choices.map((c) => (
          <DropdownMenuItem key={c.value} onClick={() => onChange(c.value)}>
            <span className="min-w-0 flex-1 truncate">{c.label}</span>
            {c.value === value && <Check aria-hidden />}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Sentence wording for a condition: "Status is Sent", "Sent at is on or after". */
function labelFor(op: Leaf['op'], kind: string): string {
  const dates = kind === 'date' || kind === 'time';
  switch (op) {
    case 'equals':
      return 'is';
    case 'not_equals':
      return 'is not';
    case 'contains':
      return 'contains';
    case 'not_contains':
      return 'does not contain';
    case 'gt':
      return dates ? 'is after' : kind === 'number' ? 'is greater than' : 'is after';
    case 'gte':
      return dates ? 'is on or after' : 'is at least';
    case 'lt':
      return dates ? 'is before' : 'is less than';
    case 'lte':
      return dates ? 'is on or before' : 'is at most';
    case 'empty':
      return 'is empty';
    case 'not_empty':
      return 'is not empty';
    case 'any_of':
      return 'is any of';
    case 'none_of':
      return 'is none of';
    case 'within_past':
      return 'is within past';
    case 'within_next':
      return 'is within next';
    case 'before_today':
      return 'is before today';
    case 'after_today':
      return 'is after today';
    case 'is_today':
      return 'is today';
  }
}

function operatorChoices(property: Property): SelectOption[] {
  const kind = kindOf(property);
  const ops: Leaf['op'][] =
    kind === 'number'
      ? ['equals', 'not_equals', 'gt', 'gte', 'lt', 'lte', 'empty', 'not_empty']
      : kind === 'date' || kind === 'time'
        ? [
            'equals',
            'not_equals',
            'gt',
            'gte',
            'lt',
            'lte',
            'within_past',
            'within_next',
            'before_today',
            'after_today',
            'is_today',
            'empty',
            'not_empty',
          ]
        : textTypes.includes(property.type) && kind === 'text'
          ? ['equals', 'not_equals', 'contains', 'not_contains', 'empty', 'not_empty']
          : kind === 'choice'
            ? ['equals', 'not_equals', 'any_of', 'none_of', 'empty', 'not_empty']
            : ['equals', 'not_equals', 'empty', 'not_empty'];
  return ops.map((op) => ({ value: op, label: labelFor(op, kind) }));
}

/** The value a condition keeps when its operator changes: lists for "any of", a number for "within", one option otherwise. */
function valueForOp(op: Leaf['op'], draft: Leaf, property: Property): CellValue | undefined {
  if (!needsValue(op)) return undefined;
  const current = draft.value;
  if (op === 'any_of' || op === 'none_of')
    return Array.isArray(current) ? current : typeof current === 'string' && current ? [current] : undefined;
  if (op === 'within_past' || op === 'within_next') return typeof current === 'number' ? current : 7;
  if (Array.isArray(current) && !['person', 'multi_select'].includes(property.type)) return current[0];
  return needsValue(draft.op) ? current : undefined;
}

/** The condition's value as the filter bar reads it: "7 days" for a relative condition. */
function valueFor(leaf: Leaf, property: Property, members: Member[]): string {
  if (leaf.op === 'within_past' || leaf.op === 'within_next')
    return typeof leaf.value === 'number' ? `${leaf.value} days` : '';
  return valueText(leaf.value, property, members);
}

/** The value of a condition as the user reads it: option names, member names, dates, Yes or No. */
function valueText(value: CellValue | undefined, property: Property, members: Member[]): string {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value === 'object' && !Array.isArray(value)) return value.start.slice(0, 10);
  const ids = Array.isArray(value) ? value : [String(value)];
  return ids
    .map(
      (id) =>
        members.find((m) => m.id === id)?.name ?? property.settings?.options?.find((o) => o.id === id)?.name ?? id,
    )
    .join(', ');
}

function choiceValue(value: CellValue | undefined): string {
  if (Array.isArray(value)) return typeof value[0] === 'string' ? value[0] : '';
  return typeof value === 'string' ? value : '';
}

/**
 * "is any of" and "is none of": tick several options. The chosen ones show as chips, each with a remove button.
 */
function MultiChoiceMenu({
  label,
  value,
  choices,
  onChange,
}: {
  label: string;
  value: string[];
  choices: SelectOption[];
  onChange: (value: string[]) => void;
}) {
  const named = (id: string) => choices.find((c) => c.value === id)?.label ?? id;
  return (
    <div className="flex min-w-40 grow basis-0 flex-wrap items-center gap-1.5">
      <DropdownMenu>
        <DropdownMenuTrigger
          render={<Button variant="outline" size="sm" className="db-choice" />}
          aria-label={label}
          title={label}
        >
          <span className={`min-w-0 truncate ${value.length ? '' : 'text-muted-foreground'}`}>
            {value.length ? 'Change values' : 'Choose values'}
          </span>
          <ChevronDown aria-hidden />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="max-h-72 min-w-44 overflow-y-auto">
          {choices.map((c) => (
            <DropdownMenuCheckboxItem
              key={c.value}
              checked={value.includes(c.value)}
              onCheckedChange={(checked) =>
                onChange(checked ? [...value, c.value] : value.filter((id) => id !== c.value))
              }
            >
              {c.label}
            </DropdownMenuCheckboxItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      {value.length > 0 && (
        <ul className="flex min-w-0 flex-wrap items-center gap-1" aria-label="Chosen values">
          {value.map((id) => (
            <li key={id}>
              <Badge variant="outline" tone="neutral" className="gap-1 pr-1">
                {named(id)}
                <button
                  type="button"
                  aria-label={`Remove ${named(id)}`}
                  className="grid size-4 place-items-center rounded-sm hover:bg-muted"
                  onClick={() => onChange(value.filter((other) => other !== id))}
                >
                  <X className="size-3" aria-hidden />
                </button>
              </Badge>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function ConditionRow({
  filter,
  properties,
  members,
  change,
  remove,
}: {
  filter: Leaf;
  properties: Property[];
  members: Member[];
  change: (filter: Leaf) => void;
  remove: () => void;
}) {
  const property = properties.find((p) => p.id === filter.propertyId) ?? properties[0];
  const kind = kindOf(property);
  const committed = JSON.stringify(filter);
  // Local draft: an in-progress rule is shown here and only reaches the view when it is complete.
  const [draft, setDraft] = useState<Leaf>(filter);
  const [text, setText] = useState(() => textFor(filter.value, property, filter.op));
  const [synced, setSynced] = useState(committed);
  const [invalid, setInvalid] = useState(false);
  if (synced !== committed) {
    setSynced(committed);
    setDraft(filter);
    setText(textFor(filter.value, property, filter.op));
    setInvalid(false);
  }
  const commit = (next: Leaf) => {
    setDraft(next);
    if (completeCondition(next, property)) {
      setInvalid(false);
      change(next);
    }
  };
  // Values apply as they are typed, once they are complete. Nothing waits for blur.
  const typed = (next: string) => {
    setText(next);
    const value = valueFromText(next, property, draft.op);
    if (value === undefined) {
      setInvalid(next.trim() !== '');
      return;
    }
    commit({ ...draft, value });
  };
  const options = ['person', 'created_by', 'edited_by'].includes(property.type)
    ? members
    : (property.settings?.options ?? []);
  return (
    <div className="db-rule" data-invalid={invalid || undefined}>
      <ChoiceMenu
        label="Rule property"
        value={property.id}
        choices={properties.map((p) => ({ value: p.id, label: p.name }))}
        onChange={(id) => commit({ propertyId: id, op: 'not_empty' })}
      />
      <ChoiceMenu
        label="Rule condition"
        value={draft.op}
        choices={operatorChoices(property)}
        onChange={(v) => {
          const op = v as Leaf['op'];
          const next = { ...draft, op, value: valueForOp(op, draft, property) };
          setText(needsValue(op) ? textFor(next.value, property, op) : '');
          setInvalid(false);
          commit(next);
        }}
      />
      {needsValue(draft.op) &&
        (draft.op === 'any_of' || draft.op === 'none_of' ? (
          <MultiChoiceMenu
            label="Rule values"
            value={Array.isArray(draft.value) ? draft.value.filter((id): id is string => typeof id === 'string') : []}
            choices={options.map((o) => ({ value: o.id, label: o.name }))}
            onChange={(ids) => commit({ ...draft, value: ids })}
          />
        ) : draft.op === 'within_past' || draft.op === 'within_next' ? (
          <div className="flex items-center gap-2 text-sm">
            <Input
              className="db-rule-input w-24"
              aria-label="Number of days"
              aria-invalid={invalid || undefined}
              type="number"
              inputMode="numeric"
              min={1}
              max={maxFilterDays}
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                const days = Number(e.target.value);
                if (Number.isInteger(days) && days >= 1 && days <= maxFilterDays) commit({ ...draft, value: days });
                else setInvalid(e.target.value.trim() !== '');
              }}
            />
            <span className="text-muted-foreground">days</span>
          </div>
        ) : kind === 'choice' ? (
          <ChoiceMenu
            label="Rule value"
            value={choiceValue(draft.value)}
            placeholder="Choose a value"
            choices={options.map((o) => ({ value: o.id, label: o.name }))}
            onChange={(id) =>
              commit({
                ...draft,
                value: ['person', 'multi_select'].includes(property.type) && !draft.op.includes('contains') ? [id] : id,
              })
            }
          />
        ) : kind === 'bool' ? (
          <ChoiceMenu
            label="Rule value"
            value={draft.value === false ? 'no' : 'yes'}
            choices={[
              { value: 'yes', label: 'Yes' },
              { value: 'no', label: 'No' },
            ]}
            onChange={(v) => commit({ ...draft, value: v === 'yes' })}
          />
        ) : kind === 'date' || kind === 'time' ? (
          <DateField className="db-rule-input" aria-label="Rule value" aria-invalid={invalid} placeholder="Pick a date" value={text} onChange={typed} />
        ) : (
          <Input
            className="db-rule-input"
            aria-label="Rule value"
            aria-invalid={invalid || undefined}
            type={kind === 'number' ? 'number' : 'text'}
            placeholder={kind === 'number' ? 'Number' : 'Type a value'}
            value={text}
            onChange={(e) => typed(e.target.value)}
          />
        ))}
      <Button variant="ghost" size="icon-sm" aria-label="Remove rule" onClick={remove}>
        <X />
      </Button>
    </div>
  );
}

function FilterGroup({
  filter,
  properties,
  members,
  change,
  remove,
  depth = 0,
}: {
  filter: FilterSet;
  properties: Property[];
  members: Member[];
  change: (filter: FilterSet) => void;
  remove?: () => void;
  depth?: number;
}) {
  return (
    <div className={`db-filter-group ${depth ? 'db-filter-group-nested' : ''}`}>
      {depth > 0 && (
        <div className="flex items-center gap-2 text-sm">
          <ChoiceMenu
            label="Group match"
            value={filter.op}
            choices={[
              { value: 'and', label: 'All of these' },
              { value: 'or', label: 'Any of these' },
            ]}
            onChange={(v) => change({ ...filter, op: v as 'and' | 'or' })}
          />
          {remove && (
            <Button variant="ghost" size="sm" className="ml-auto" aria-label="Remove group" onClick={remove}>
              <X />
              Remove group
            </Button>
          )}
        </div>
      )}
      {filter.filters.map((f, i) =>
        'filters' in f ? (
          <FilterGroup
            key={i}
            filter={f}
            properties={properties}
            members={members}
            depth={depth + 1}
            change={(next) => change({ ...filter, filters: filter.filters.map((x, j) => (j === i ? next : x)) })}
            remove={() => change({ ...filter, filters: filter.filters.filter((_, j) => j !== i) })}
          />
        ) : (
          <ConditionRow
            key={i}
            filter={f}
            properties={properties}
            members={members}
            change={(next) => change({ ...filter, filters: filter.filters.map((x, j) => (j === i ? next : x)) })}
            remove={() => change({ ...filter, filters: filter.filters.filter((_, j) => j !== i) })}
          />
        ),
      )}
      <div className="flex flex-wrap gap-1">
        <Button
          size="sm"
          variant="ghost"
          disabled={!properties.length}
          onClick={() =>
            change({
              ...filter,
              filters: [...filter.filters, { propertyId: properties[0].id, op: 'not_empty' }],
            })
          }
        >
          <Plus />
          Add rule
        </Button>
        {depth < 3 && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => change({ ...filter, filters: [...filter.filters, { op: 'or', filters: [] }] })}
          >
            <Plus />
            Add group
          </Button>
        )}
      </div>
    </div>
  );
}

/** The filter panel: rules read as sentences, a live match count, and Clear all inside the panel. */
function FilterPanel({
  properties,
  members,
  config,
  change,
  editable,
  matched,
  totalRows,
}: {
  properties: Property[];
  members: Member[];
  config: ViewConfig;
  change: (config: ViewConfig) => void;
  editable: boolean;
  matched?: number;
  totalRows?: number;
}) {
  const root = asSet(config.filters);
  const count = countConditions(config.filters);
  const apply = (next: FilterSet) => change({ ...config, filters: next.filters.length ? next : undefined });
  return (
    <div className="db-panel-stack">
      <div className="db-panel-head">
        <p className="font-medium">Filter</p>
        <span className="text-sm text-muted-foreground">Show rows where</span>
        <ChoiceMenu
          label="Combine rules"
          value={root.op}
          choices={[
            { value: 'and', label: 'All of these rules' },
            { value: 'or', label: 'Any of these rules' },
          ]}
          onChange={(v) => change({ ...config, filters: { ...root, op: v as 'and' | 'or' } })}
          disabled={!editable}
        />
      </div>
      <fieldset disabled={!editable} className="db-panel-body">
        {count === 0 && <p className="text-sm text-muted-foreground">No rules yet. Every row is shown.</p>}
        <FilterGroup filter={root} properties={properties} members={members} change={apply} />
      </fieldset>
      <div className="db-panel-foot">
        <span className="tabular-nums">
          {matched !== undefined && totalRows !== undefined && count > 0 ? (
            <>
              <strong>{matched.toLocaleString('en-IN')}</strong> matching {matched === 1 ? 'row' : 'rows'} out of{' '}
              {totalRows.toLocaleString('en-IN')}
            </>
          ) : (
            plural(totalRows ?? 0, 'row')
          )}
        </span>
        {count > 0 && editable && (
          <Button variant="ghost" size="sm" onClick={() => change({ ...config, filters: undefined })}>
            Clear all
          </Button>
        )}
      </div>
    </div>
  );
}

function sortLabels(property: Property | undefined): { asc: string; desc: string } {
  const kind = property ? kindOf(property) : 'text';
  if (kind === 'date' || kind === 'time') return { asc: 'Oldest first', desc: 'Newest first' };
  if (kind === 'number') return { asc: 'Low to high', desc: 'High to low' };
  if (kind === 'text') return { asc: 'A to Z', desc: 'Z to A' };
  return { asc: 'Ascending', desc: 'Descending' };
}

function SortPanel({
  properties,
  config,
  change,
  editable,
}: {
  properties: Property[];
  config: ViewConfig;
  change: (config: ViewConfig) => void;
  editable: boolean;
}) {
  const sorts = config.sorts ?? [];
  const setSorts = (next: Sort[]) => change({ ...config, sorts: next });
  return (
    <div className="db-panel-stack">
      <div className="db-panel-head">
        <p className="font-medium">Sort</p>
        <span className="text-sm text-muted-foreground">Up to 10 levels</span>
      </div>
      <fieldset disabled={!editable} className="db-panel-body">
        <p className="db-panel-label">Order by</p>
        {sorts.length === 0 && <p className="text-sm text-muted-foreground">Rows keep their order.</p>}
        {sorts.map((sort, i) => {
          const labels = sortLabels(properties.find((p) => p.id === sort.propertyId));
          const dates = labels.desc === 'Newest first';
          const options: { value: 'asc' | 'desc'; label: string }[] = dates
            ? [
                { value: 'desc', label: labels.desc },
                { value: 'asc', label: labels.asc },
              ]
            : [
                { value: 'asc', label: labels.asc },
                { value: 'desc', label: labels.desc },
              ];
          const setSort = (patch: Partial<Sort>) =>
            setSorts(sorts.map((s, j) => (j === i ? { ...s, ...patch } : s)));
          return (
            <div className="db-sort-row" key={i}>
              <ChoiceMenu
                label={`Sort ${i + 1} property`}
                value={sort.propertyId}
                choices={properties.map((p) => ({ value: p.id, label: p.name }))}
                onChange={(id) => setSort({ propertyId: id })}
              />
              <div role="group" aria-label={`Sort ${i + 1} direction`} className="db-segmented">
                {options.map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    aria-pressed={sort.direction === option.value}
                    onClick={() => setSort({ direction: option.value })}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={`Remove sort ${i + 1}`}
                onClick={() => setSorts(sorts.filter((_, j) => j !== i))}
              >
                <X />
              </Button>
            </div>
          );
        })}
        {sorts.length < 10 && properties.length > 0 && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setSorts([...sorts, { propertyId: properties[0].id, direction: 'asc' }])}
          >
            <Plus />
            Add sort
          </Button>
        )}
      </fieldset>
    </div>
  );
}

/** A toolbar button that opens a panel: a popover on a laptop, a bottom sheet on a phone. */
function PanelButton({
  label,
  icon,
  summary,
  count = 0,
  wide = false,
  variant = 'toolbar',
  children: content,
}: {
  label: string;
  icon: ReactNode;
  /** `dock` is the phone's bottom bar, where the button takes an equal share of the width. */
  variant?: 'toolbar' | 'dock';
  summary?: string;
  count?: number;
  wide?: boolean;
  /** The panel, or a function given a way to close it, for a panel that hands off to a sheet. */
  children: ReactNode | ((close: () => void) => ReactNode);
}) {
  const mobile = useIsMobile();
  const [open, setOpen] = useState(false);
  const children = typeof content === 'function' ? content(() => setOpen(false)) : content;
  const contents = (
    <>
      {icon}
      <span className="db-tool-label">{label}</span>
      {summary && <span className="db-tool-summary">{summary}</span>}
      {count > 0 && <span className="db-count-badge tabular-nums">{count}</span>}
    </>
  );
  const className = variant === 'dock' ? 'db-dock-tool' : `db-tool ${count ? 'db-tool-active' : ''}`;
  if (mobile)
    return (
      <>
        <Button variant="outline" size="sm" aria-label={label} className={className} onClick={() => setOpen(true)}>
          {contents}
        </Button>
        <Sheet open={open} onOpenChange={setOpen}>
          <SheetContent side="bottom" className="db-sheet-panel p-0">
            <SheetHeader className="sr-only">
              <SheetTitle>{label}</SheetTitle>
              <SheetDescription>{label} for this view</SheetDescription>
            </SheetHeader>
            {children}
          </SheetContent>
        </Sheet>
      </>
    );
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger render={<Button variant="outline" size="sm" aria-label={label} className={className} />}>
        {contents}
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className={`db-panel p-0 ${wide ? 'w-[min(34rem,calc(100vw-2rem))]' : 'w-[min(26rem,calc(100vw-2rem))]'}`}
      >
        {children}
      </PopoverContent>
    </Popover>
  );
}

// The toolbar's end (New and the template chooser) gives its room to search below 640px (tableViews.css).
const narrowToolbar = '(max-width: 639px)';
function useNarrowToolbar() {
  return useSyncExternalStore(
    (change) => {
      const query = window.matchMedia(narrowToolbar);
      query.addEventListener('change', change);
      return () => query.removeEventListener('change', change);
    },
    () => window.matchMedia(narrowToolbar).matches,
  );
}

export function ViewControls({
  properties,
  members,
  config,
  change,
  editable,
  search,
  setSearch,
  type = 'table',
  actions,
  templateChoices,
  trailing,
  matched,
  totalRows,
  description = 'Shared with everyone who can see this database.',
  dock,
  onAddProperty,
}: {
  /** Adds a property to the database, from the Properties panel. Only for someone who may change its properties. */
  onAddProperty?: () => void;
  type?: ViewType;
  actions?: (templates: ReactNode) => ReactNode;
  templateChoices?: ReactNode;
  trailing?: ReactNode;
  /**
   * On a phone, the bottom bar: Filter and Sort move there, and this node (New row) sits beside them.
   * Without it, the toolbar keeps every tool.
   */
  dock?: ReactNode;
  description?: string;
  properties: Property[];
  members: Member[];
  config: ViewConfig;
  change: (config: ViewConfig) => void;
  editable: boolean;
  search: string;
  setSearch: (search: string) => void;
  /** Rows that match the current filter and the database's total, for the live count. */
  matched?: number;
  totalRows?: number;
}) {
  const [panel, setPanel] = useState<string | null>(null);
  const [actionsPage, setActionsPage] = useState<'templates' | 'actions' | null>(null);
  const actionPageItem = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (actionsPage) actionPageItem.current?.focus();
  }, [actionsPage]);
  const narrowToolbar = useNarrowToolbar();
  const mobile = useIsMobile();
  const visible = config.visibleProperties ?? properties.map((p) => p.id);
  const filterCount = countConditions(config.filters);
  const refs = leafRefs(config.filters);
  const group = properties.find((p) => p.id === config.groupBy);
  const firstSort = config.sorts?.[0];
  const firstSortProperty = properties.find((p) => p.id === firstSort?.propertyId);
  const removeChip = (path: number[]) => {
    if (!path.length) return change({ ...config, filters: undefined });
    const next = removeAt(asSet(config.filters), path);
    change({ ...config, filters: next.filters.length ? next : undefined });
  };
  const docked = mobile && dock !== undefined;
  const variant = docked ? 'dock' : 'toolbar';
  // Filter and Sort are one element each, rendered in the toolbar or, on a phone, in the bottom bar.
  const filterTool = (
    <PanelButton label="Filter" variant={variant} icon={<ListFilter />} count={filterCount} wide>
      <FilterPanel
        properties={properties}
        members={members}
        config={config}
        change={change}
        editable={editable}
        matched={matched}
        totalRows={totalRows}
      />
    </PanelButton>
  );
  const sortTool = (
    <PanelButton
      label="Sort"
      variant={variant}
      icon={<ArrowDownWideNarrow />}
      count={config.sorts?.length ?? 0}
      summary={
        firstSortProperty
          ? `${firstSortProperty.name}, ${sortLabels(firstSortProperty)[firstSort?.direction === 'desc' ? 'desc' : 'asc']}`
          : undefined
      }
    >
      <SortPanel properties={properties} config={config} change={change} editable={editable} />
    </PanelButton>
  );
  return (
    <>
      <div className="db-toolbar-row">
        <div className="db-toolbar-tools" role="toolbar" aria-label="View tools">
          {!docked && filterTool}
          {!docked && sortTool}
          <PanelButton label="Group" icon={<Group />} count={group ? 1 : 0} summary={group?.name}>
            <div className="db-panel-stack">
              <div className="db-panel-head">
                <p className="font-medium">Group by</p>
              </div>
              <fieldset disabled={!editable} className="db-panel-body">
                <ChoiceMenu
                  label="Group by"
                  value={config.groupBy ?? ''}
                  placeholder="None"
                  choices={[{ value: '', label: 'None' }, ...properties.map((p) => ({ value: p.id, label: p.name }))]}
                  onChange={(id) => change({ ...config, groupBy: id || undefined })}
                />
                <p className="text-xs text-muted-foreground">Groups show as sections in the table.</p>
              </fieldset>
            </div>
          </PanelButton>
          <PanelButton label="Properties" icon={<Columns3 />}>
            {(close) => (
              <PropertiesPanel
                properties={properties}
                config={config}
                change={change}
                editable={editable}
                visible={visible}
                onAdd={
                  onAddProperty &&
                  (() => {
                    close();
                    onAddProperty();
                  })
                }
              />
            )}
          </PanelButton>
          <DropdownMenu
            onOpenChange={(open) => {
              if (!open) setActionsPage(null);
            }}
          >
            <DropdownMenuTrigger
              render={<Button variant="outline" size="icon-sm" />}
              aria-label="Database actions"
              title="Database actions"
            >
              <MoreHorizontal />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-56">
              {actionsPage === 'templates' && narrowToolbar && templateChoices ? (
                <>
                  <DropdownMenuItem ref={actionPageItem} closeOnClick={false} onClick={() => setActionsPage('actions')}>
                    <ArrowLeft />
                    Back to database actions
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  {templateChoices}
                </>
              ) : (
                <>
                  <DropdownMenuItem onClick={() => setPanel('View settings')}>
                    <Settings2 />
                    View settings
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  {actions?.(narrowToolbar && templateChoices ? (
                    <DropdownMenuItem ref={actionPageItem} closeOnClick={false} onClick={() => setActionsPage('templates')}>
                      Templates
                      <ChevronRight className="ml-auto" />
                    </DropdownMenuItem>
                  ) : null)}
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        <div className="db-toolbar-end">
          <label className="db-search-field">
            <Search aria-hidden />
            <span className="sr-only">Search rows</span>
            <Input
              type="search"
              placeholder="Search"
              aria-label="Search rows"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </label>
          {trailing}
        </div>
      </div>
      {docked &&
        createPortal(
          <nav className="db-phone-dock" aria-label="View actions">
            {filterTool}
            {sortTool}
            {dock}
          </nav>,
          document.body,
        )}
      {refs.length > 0 && (
        <div className="db-filter-chips" aria-label="Active filters">
          {refs.map((ref, i) => {
            const property = properties.find((p) => p.id === ref.leaf.propertyId);
            const text = property ? valueFor(ref.leaf, property, members) : '';
            return (
              <span className="db-filter-chip" key={`${ref.path.join('.')}-${i}`}>
                <span className="min-w-0 truncate">
                  {property?.name ?? 'Removed property'} {property ? labelFor(ref.leaf.op, kindOf(property)) : ''}
                  {needsValue(ref.leaf.op) && text ? ` ${text}` : ''}
                </span>
                {editable && (
                  <button
                    type="button"
                    aria-label={`Remove filter ${property?.name ?? ''}`}
                    onClick={() => removeChip(ref.path)}
                  >
                    <X aria-hidden />
                  </button>
                )}
              </span>
            );
          })}
          {editable && (
            <Button variant="ghost" size="sm" onClick={() => change({ ...config, filters: undefined })}>
              Clear all
            </Button>
          )}
        </div>
      )}
      <Sheet
        open={!!panel}
        onOpenChange={(open) => {
          if (!open) setPanel(null);
        }}
      >
        <SheetContent className="w-full! max-w-xl! overflow-y-auto">
          <SheetHeader>
            <SheetTitle>{panel}</SheetTitle>
            <SheetDescription>{description}</SheetDescription>
          </SheetHeader>
          <div className="space-y-6 p-5 db-controls">
            {panel === 'View settings' && (
              <>
                <LayoutSettings
                  type={type}
                  properties={properties}
                  config={config}
                  change={change}
                  editable={editable}
                />
                <fieldset disabled={!editable} className="space-y-1">
                  <legend className="mb-2 text-sm font-medium">Calculate</legend>
                  {properties.map((p) => (
                    <div key={p.id} className="flex min-h-9 items-center gap-3 text-sm">
                      <span className="min-w-0 flex-1 truncate">{p.name}</span>
                      <OptionSelect
                        size="sm"
                        aria-label={`Total for ${p.name}`}
                        className="w-36"
                        value={config.totals?.[p.id] ?? ''}
                        onChange={(value) => {
                          const totals = { ...config.totals };
                          if (value) totals[p.id] = value as 'sum';
                          else delete totals[p.id];
                          change({ ...config, totals });
                        }}
                        options={[
                          { value: '', label: 'No total' },
                          { value: 'count', label: 'Count' },
                          ...(resultType(p) === 'number'
                            ? ['sum', 'average', 'min', 'max'].map((v) => ({ value: v, label: totalLabel(v) }))
                            : []),
                        ]}
                      />
                    </div>
                  ))}
                </fieldset>
                <label className="flex min-h-9 items-center gap-3 text-sm">
                  <span className="flex-1">Freeze columns</span>
                  <Input
                    disabled={!editable}
                    type="number"
                    min={0}
                    max={visible.length}
                    className="h-7 w-20"
                    aria-label="Frozen columns"
                    value={config.frozen ?? 1}
                    onChange={(e) => change({ ...config, frozen: Number(e.target.value) })}
                  />
                </label>
              </>
            )}
          </div>
        </SheetContent>
      </Sheet>
    </>
  );
}

function countConditions(filter: Filter | undefined): number {
  if (!filter) return 0;
  if ('filters' in filter) return filter.filters.reduce((sum, f) => sum + countConditions(f), 0);
  return 1;
}

/**
 * Show, hide and reorder properties. The last visible property cannot be hidden: a table with no
 * columns has no active cell. Order changes use buttons as well as drag, so they work on a phone.
 */
function PropertiesPanel({
  properties,
  config,
  change,
  editable,
  visible,
  onAdd,
}: {
  properties: Property[];
  config: ViewConfig;
  change: (config: ViewConfig) => void;
  editable: boolean;
  visible: string[];
  onAdd?: () => void;
}) {
  const shownProperties = visible.map((id) => properties.find((p) => p.id === id)).filter((p): p is Property => !!p);
  const hiddenProperties = properties.filter((p) => !visible.includes(p.id));
  const setVisible = (ids: string[]) => change({ ...config, visibleProperties: ids });
  return (
    <div className="p-3">
      <p className="mb-2 px-1 text-sm font-medium">Properties</p>
      <fieldset disabled={!editable} className="space-y-0.5">
        {shownProperties.map((p, index) => (
          <div key={p.id} className="flex items-center gap-1 rounded-md px-1 py-1 hover:bg-muted">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={`Hide ${p.name}`}
              disabled={visible.length === 1}
              title={visible.length === 1 ? 'At least one property stays visible' : undefined}
              onClick={() => setVisible(visible.filter((id) => id !== p.id))}
            >
              <Eye />
            </Button>
            <span className="flex-1 truncate">{p.name}</span>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={`Move ${p.name} up`}
              disabled={index === 0}
              onClick={() => {
                const next = [...visible];
                [next[index - 1], next[index]] = [next[index], next[index - 1]];
                setVisible(next);
              }}
            >
              <ChevronUp />
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={`Move ${p.name} down`}
              disabled={index === shownProperties.length - 1}
              onClick={() => {
                const next = [...visible];
                [next[index], next[index + 1]] = [next[index + 1], next[index]];
                setVisible(next);
              }}
            >
              <ChevronDown />
            </Button>
          </div>
        ))}
        {hiddenProperties.length > 0 && <p className="px-1 pt-3 pb-1 text-xs text-muted-foreground">Hidden</p>}
        {hiddenProperties.map((p) => (
          <div key={p.id} className="flex items-center gap-1 rounded-md px-1 py-1 text-muted-foreground hover:bg-muted">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={`Show ${p.name}`}
              onClick={() => setVisible([...visible, p.id])}
            >
              <EyeOff />
            </Button>
            <span className="flex-1 truncate">{p.name}</span>
          </div>
        ))}
      </fieldset>
      <p className="px-1 pt-2 text-xs text-muted-foreground">Hidden properties keep their values.</p>
      {onAdd && (
        <Button variant="ghost" size="sm" className="mt-2" onClick={onAdd}>
          <Plus />
          Add property
        </Button>
      )}
    </div>
  );
}

function LayoutSettings({
  type,
  properties,
  config,
  change,
  editable,
}: {
  type: ViewType;
  properties: Property[];
  config: ViewConfig;
  change: (config: ViewConfig) => void;
  editable: boolean;
}) {
  const settings = config.settings ?? {};
  const select = (
    key: keyof NonNullable<ViewConfig['settings']>,
    label: string,
    choices: { id: string; name: string }[],
    fallback = '',
  ) => (
    <div className="flex min-h-9 items-center gap-3 text-sm">
      <span className="flex-1">{label}</span>
      <OptionSelect
        size="sm"
        aria-label={label}
        className="w-40"
        value={String(settings[key] ?? fallback)}
        onChange={(value) => change({ ...config, settings: { ...settings, [key]: value || undefined } })}
        options={[
          { value: '', label: key === 'swimlane' ? 'None' : key === 'endDateProperty' ? 'Date range' : 'Automatic' },
          ...choices.map((choice) => ({ value: choice.id, label: choice.name })),
        ]}
      />
    </div>
  );
  const dates = properties.filter((p) => p.type === 'date');
  // A table or a list has no layout settings of its own.
  if (!['board', 'gallery', 'calendar', 'timeline'].includes(type)) return null;
  return (
    <fieldset disabled={!editable} className="space-y-1">
      <legend className="mb-2 text-sm font-medium">Layout · {type[0].toUpperCase() + type.slice(1)}</legend>
      {type === 'board' && (
        <>
          {select(
            'swimlane',
            'Swimlanes',
            properties.filter((p) => ['select', 'status', 'person'].includes(p.type) && p.id !== config.groupBy),
          )}
          <label className="flex min-h-9 items-center gap-2 text-sm">
            <input
              type="checkbox"
              className="db-check"
              checked={(settings as typeof settings & { showEmptyGroups?: boolean }).showEmptyGroups ?? false}
              onChange={(e) => {
                const next = { ...settings, showEmptyGroups: e.target.checked };
                change({ ...config, settings: next });
              }}
            />
            Show empty unassigned group
          </label>
        </>
      )}
      {type === 'gallery' && (
        <>
          {select(
            'coverProperty',
            'Cover',
            properties.filter((p) => p.type === 'files'),
          )}
          {select(
            'cardSize',
            'Card size',
            ['small', 'medium', 'large'].map((id) => ({ id, name: id[0].toUpperCase() + id.slice(1) })),
            'medium',
          )}
        </>
      )}
      {['calendar', 'timeline'].includes(type) && select('dateProperty', 'Date property', dates)}
      {type === 'calendar' &&
        select(
          'calendarMode',
          'Calendar mode',
          [
            { id: 'month', name: 'Month' },
            { id: 'week', name: 'Week' },
          ],
          'month',
        )}
      {type === 'timeline' && (
        <>
          {select(
            'timelineZoom',
            'Timeline zoom',
            ['day', 'week', 'month', 'quarter'].map((id) => ({ id, name: id[0].toUpperCase() + id.slice(1) })),
            'day',
          )}
          {select(
            'endDateProperty',
            'End date',
            dates.filter((p) => p.id !== (settings.dateProperty ?? dates[0]?.id)),
          )}
          <label className="flex min-h-9 items-center gap-2 text-sm">
            <input
              type="checkbox"
              className="db-check"
              checked={settings.timelineTable !== false}
              onChange={(e) => change({ ...config, settings: { ...settings, timelineTable: e.target.checked } })}
            />
            Show properties
          </label>
        </>
      )}
    </fieldset>
  );
}
