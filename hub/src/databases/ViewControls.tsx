import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Check, ChevronDown, ChevronUp, Ellipsis, Eye, EyeOff, ListFilter, Plus, Search, X } from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuCheckboxItem,
  DropdownMenuItem,
} from '@/components/ui/dropdown-menu';
import { Badge } from '@/components/ui/badge';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { DateField } from '@/components/DateField';
import { Hint } from '@/components/Hint';
import { FilterChip } from '@/components/ui/filter-chip';
import { DisplayButton, DisplayRow, DisplaySection, DisplaySwitch } from '@/components/ui/toolbar';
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
import { chipParts, labelFor, type Member } from './filterWords';
import { cn } from '@/lib/utils';
import {
  resultType,
  type CellValue,
  type Filter,
  type Property,
  type Sort,
  type ViewConfig,
  type ViewType,
} from '../../shared/databases';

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
        render={<Button variant="secondary" size="sm" className={cn('db-choice', className)} disabled={disabled} />}
        aria-label={label}
      >
        <span className={cn('min-w-0 truncate font-normal', !current && 'text-subtle-foreground')}>
          {current ? current.label : placeholder}
        </span>
        <ChevronDown aria-hidden className="ml-auto text-faint-foreground" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-h-72 min-w-48 overflow-y-auto">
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
    <div className="flex min-w-40 grow basis-0 flex-wrap items-center gap-1">
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button variant="secondary" size="sm" className="db-choice" />} aria-label={label}>
          <span className={cn('min-w-0 truncate font-normal', !value.length && 'text-subtle-foreground')}>
            {value.length ? 'Change values' : 'Choose values'}
          </span>
          <ChevronDown aria-hidden className="ml-auto text-faint-foreground" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="max-h-72 min-w-48 overflow-y-auto">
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
              <Badge variant="outline" tone="neutral" className="gap-0.5 pr-0.5">
                {named(id)}
                <Hint label={`Remove ${named(id)}`}>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    className="size-4 rounded-xs"
                    aria-label={`Remove ${named(id)}`}
                    onClick={() => onChange(value.filter((other) => other !== id))}
                  >
                    <X className="size-3" aria-hidden />
                  </Button>
                </Hint>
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
              className="db-rule-input w-20"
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
          <DateField
            className="db-rule-input"
            aria-label="Rule value"
            aria-invalid={invalid}
            placeholder="Pick a date"
            value={text}
            onChange={typed}
          />
        ) : (
          <Input
            className="db-rule-input"
            aria-label="Rule value"
            aria-invalid={invalid || undefined}
            type={kind === 'number' ? 'number' : 'text'}
            placeholder={kind === 'number' ? 'Number' : 'Value'}
            value={text}
            onChange={(e) => typed(e.target.value)}
          />
        ))}
      <Hint label="Remove rule">
        <Button variant="ghost" size="icon-sm" aria-label="Remove rule" className="ml-auto" onClick={remove}>
          <X />
        </Button>
      </Hint>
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
  // Rows are keyed by place, and a rule keeps an unfinished edit (a condition still waiting for its value) to
  // itself. After a removal the rule below moved up into the removed one's place and showed its unfinished edit
  // instead of its own saved rule. Each removal draws the rows afresh from what is saved.
  const [removals, setRemovals] = useState(0);
  const removeRule = (i: number) => {
    setRemovals((n) => n + 1);
    change({ ...filter, filters: filter.filters.filter((_, j) => j !== i) });
  };
  return (
    <div className={cn('db-filter-group', depth > 0 && 'db-filter-group-nested')}>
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
            <Button variant="ghost" size="xs" className="ml-auto" aria-label="Remove group" onClick={remove}>
              Remove group
            </Button>
          )}
        </div>
      )}
      {filter.filters.map((f, i) =>
        'filters' in f ? (
          <FilterGroup
            key={`${removals}-${i}`}
            filter={f}
            properties={properties}
            members={members}
            depth={depth + 1}
            change={(next) => change({ ...filter, filters: filter.filters.map((x, j) => (j === i ? next : x)) })}
            remove={() => removeRule(i)}
          />
        ) : (
          <ConditionRow
            key={`${removals}-${i}`}
            filter={f}
            properties={properties}
            members={members}
            change={(next) => change({ ...filter, filters: filter.filters.map((x, j) => (j === i ? next : x)) })}
            remove={() => removeRule(i)}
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

/** The filter panel: rules read as sentences, a live match count, and Clear inside the panel. */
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
        <span className="text-sm text-muted-foreground">Show rows where</span>
        <ChoiceMenu
          label="Combine rules"
          value={root.op}
          choices={[
            { value: 'and', label: 'all rules match' },
            { value: 'or', label: 'any rule matches' },
          ]}
          onChange={(v) => change({ ...config, filters: { ...root, op: v as 'and' | 'or' } })}
          disabled={!editable}
        />
      </div>
      <fieldset disabled={!editable} className="db-panel-body">
        <FilterGroup filter={root} properties={properties} members={members} change={apply} />
      </fieldset>
      <div className="db-panel-foot">
        <span className="tabular-nums">
          {matched !== undefined && totalRows !== undefined && count > 0
            ? `${matched.toLocaleString('en-IN')} of ${plural(totalRows, 'row')}`
            : plural(totalRows ?? 0, 'row')}
        </span>
        {count > 0 && editable && (
          <Button variant="ghost" size="xs" onClick={() => change({ ...config, filters: undefined })}>
            Clear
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

/** Sort levels, inside Display: a property and a direction each, up to ten. */
function SortRows({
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
    <fieldset disabled={!editable} className="flex min-w-0 flex-col gap-1">
      {sorts.map((sort, i) => {
        const labels = sortLabels(properties.find((p) => p.id === sort.propertyId));
        const setSort = (patch: Partial<Sort>) => setSorts(sorts.map((s, j) => (j === i ? { ...s, ...patch } : s)));
        return (
          <div className="db-sort-row" key={i}>
            <ChoiceMenu
              label={`Sort ${i + 1} property`}
              value={sort.propertyId}
              choices={properties.map((p) => ({ value: p.id, label: p.name }))}
              onChange={(id) => setSort({ propertyId: id })}
            />
            <ChoiceMenu
              label={`Sort ${i + 1} direction`}
              value={sort.direction}
              choices={[
                { value: 'asc', label: labels.asc },
                { value: 'desc', label: labels.desc },
              ]}
              onChange={(direction) => setSort({ direction: direction as Sort['direction'] })}
            />
            <Hint label="Remove sort">
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={`Remove sort ${i + 1}`}
                onClick={() => setSorts(sorts.filter((_, j) => j !== i))}
              >
                <X />
              </Button>
            </Hint>
          </div>
        );
      })}
      {sorts.length < 10 && properties.length > 0 && (
        <Button
          variant="ghost"
          size="sm"
          className="self-start"
          onClick={() => setSorts([...sorts, { propertyId: properties[0].id, direction: 'asc' }])}
        >
          <Plus />
          Add sort
        </Button>
      )}
    </fieldset>
  );
}

/** The Filter control: a 28 px ghost with its count, opening the rules in a popover (a bottom sheet on a phone). */
function FilterTool({
  count,
  open,
  setOpen,
  children,
}: {
  count: number;
  open: boolean;
  setOpen: (open: boolean) => void;
  children: ReactNode;
}) {
  const mobile = useIsMobile();
  const face = (
    <>
      <ListFilter aria-hidden />
      <span className="max-lg:hidden">Filter</span>
      {count > 0 && <span className="db-count tabular-nums">{count}</span>}
    </>
  );
  const label = count ? `Filter, ${plural(count, 'rule')}` : 'Filter';
  if (mobile)
    return (
      <>
        <Button variant="ghost" size="sm" aria-label={label} onClick={() => setOpen(true)}>
          {face}
        </Button>
        <Sheet open={open} onOpenChange={setOpen}>
          <SheetContent side="bottom" className="db-sheet-panel p-0">
            <SheetHeader className="sr-only">
              <SheetTitle>Filter</SheetTitle>
              <SheetDescription>Rules for the rows this view shows</SheetDescription>
            </SheetHeader>
            {children}
          </SheetContent>
        </Sheet>
      </>
    );
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Hint label="Filter">
        <PopoverTrigger render={<Button variant="ghost" size="sm" aria-label={label} />}>{face}</PopoverTrigger>
      </Hint>
      <PopoverContent align="end" className="db-panel w-140 max-w-[calc(100vw-2rem)] gap-0 p-0">
        {children}
      </PopoverContent>
    </Popover>
  );
}

/** What the rows are searched for. `typed` marks one that came from the search field itself. */
export type RowSearch = { words: string; typed?: boolean };

const SEARCH_PAUSE_MS = 250;

/**
 * Search: a 28 px icon that opens a field in its place, which stays while it holds text. Each search is a new question to the
 * server and a table made anew, so it goes once the typing pauses, and until then a key draws only this field.
 */
export function SearchTool({ search, setSearch }: { search: RowSearch; setSearch: (search: RowSearch) => void }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState(search.words);
  const [seen, setSeen] = useState(search);
  const field = useRef<HTMLInputElement>(null);
  // Something else set the search, such as "Clear filters": the field takes it over, and words still waiting to go are dropped.
  // One that was typed here is left alone, as more may have been typed since.
  if (seen !== search) {
    setSeen(search);
    if (!search.typed) setText(search.words);
  }
  useEffect(() => {
    if (text === search.words) return;
    const timer = setTimeout(() => setSearch({ words: text, typed: true }), SEARCH_PAUSE_MS);
    return () => clearTimeout(timer);
  }, [text, search, setSearch]);
  if (!open && !text)
    return (
      <Hint label="Search rows">
        <Button variant="ghost" size="icon-sm" aria-label="Search rows" onClick={() => setOpen(true)}>
          <Search />
        </Button>
      </Hint>
    );
  return (
    <label className="db-search-field">
      <Search aria-hidden />
      <span className="sr-only">Search rows</span>
      <Input
        ref={field}
        type="search"
        placeholder="Search"
        aria-label="Search rows"
        autoFocus={open}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onBlur={() => {
          if (!text) setOpen(false);
        }}
        onKeyDown={(e) => {
          if (e.key !== 'Escape') return;
          e.preventDefault();
          setText('');
          setSearch({ words: '', typed: true });
          setOpen(false);
        }}
      />
    </label>
  );
}

/**
 * A view's bar (docs/design/kernel-ui-spec.md 7, database): the view tabs on the left, then Filter, Display (sort,
 * group, properties and layout inside), a search icon, New and the database's "⋯". The rules that are set show as
 * FilterChips on a row of their own under it.
 */
export function ViewControls({
  properties,
  members,
  config,
  change,
  editable,
  search,
  setSearch,
  type = 'table',
  lead,
  actions,
  trailing,
  matched,
  totalRows,
  description = 'Shared with everyone who can see this database.',
  onAddProperty,
}: {
  /** Adds a property to the database, from the Display popover. Only for someone who may change its properties. */
  onAddProperty?: () => void;
  type?: ViewType;
  /** What sits at the bar's start: the database's view tabs, or a linked view's name. */
  lead?: ReactNode;
  /** The "⋯" menu's items. */
  actions?: ReactNode;
  /** The creation action, New. */
  trailing?: ReactNode;
  description?: string;
  properties: Property[];
  members: Member[];
  config: ViewConfig;
  change: (config: ViewConfig) => void;
  editable: boolean;
  search: RowSearch;
  setSearch: (search: RowSearch) => void;
  /** Rows that match the current filter and the database's total, for the live count. */
  matched?: number;
  totalRows?: number;
}) {
  const [settings, setSettings] = useState(false);
  const [filtering, setFiltering] = useState(false);
  const visible = config.visibleProperties ?? properties.map((p) => p.id);
  const filterCount = countConditions(config.filters);
  const refs = leafRefs(config.filters);
  const removeChip = (path: number[]) => {
    if (!path.length) return change({ ...config, filters: undefined });
    const next = removeAt(asSet(config.filters), path);
    change({ ...config, filters: next.filters.length ? next : undefined });
  };
  return (
    <>
      <div className="db-viewbar">
        {lead && <div className="db-viewbar-lead">{lead}</div>}
        <div className="db-tools" role="toolbar" aria-label="View tools">
          <FilterTool count={filterCount} open={filtering} setOpen={setFiltering}>
            <FilterPanel
              properties={properties}
              members={members}
              config={config}
              change={change}
              editable={editable}
              matched={matched}
              totalRows={totalRows}
            />
          </FilterTool>
          <DisplayButton>
            <LayoutSettings type={type} properties={properties} config={config} change={change} editable={editable} />
            <DisplaySection label="Group">
              <DisplayRow label="Group by">
                <OptionSelect
                  size="sm"
                  aria-label="Group by"
                  className="w-32"
                  disabled={!editable}
                  value={config.groupBy ?? ''}
                  onChange={(id) => change({ ...config, groupBy: id || undefined })}
                  options={[{ value: '', label: 'None' }, ...properties.map((p) => ({ value: p.id, label: p.name }))]}
                />
              </DisplayRow>
            </DisplaySection>
            <DisplaySection label="Sort">
              <SortRows properties={properties} config={config} change={change} editable={editable} />
            </DisplaySection>
            <DisplaySection label="Properties">
              <PropertiesList
                properties={properties}
                config={config}
                change={change}
                editable={editable}
                visible={visible}
                onAdd={onAddProperty}
              />
            </DisplaySection>
          </DisplayButton>
          <SearchTool search={search} setSearch={setSearch} />
          {trailing}
          <DropdownMenu>
            <Hint label="Database actions">
              <DropdownMenuTrigger render={<Button variant="ghost" size="icon-sm" aria-label="Database actions" />}>
                <Ellipsis />
              </DropdownMenuTrigger>
            </Hint>
            <DropdownMenuContent align="end" width="md">
              <DropdownMenuItem onClick={() => setSettings(true)}>Totals and frozen columns</DropdownMenuItem>
              {actions}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
      {refs.length > 0 && (
        <div className="db-chips" aria-label="Active filters">
          {refs.map((ref, i) => {
            const property = properties.find((p) => p.id === ref.leaf.propertyId);
            const { op, values } = chipParts(ref.leaf, property, members);
            return (
              <FilterChip
                key={`${ref.path.join('.')}-${i}`}
                field={property?.name ?? 'Removed property'}
                op={op}
                values={values}
                onEdit={() => setFiltering(true)}
                onRemove={() => (editable ? removeChip(ref.path) : setFiltering(true))}
              />
            );
          })}
          {editable && (
            <Button variant="ghost" size="xs" onClick={() => change({ ...config, filters: undefined })}>
              Clear
            </Button>
          )}
        </div>
      )}
      <Sheet open={settings} onOpenChange={setSettings}>
        <SheetContent className="w-full! max-w-xl! overflow-y-auto">
          <SheetHeader>
            <SheetTitle>Totals and frozen columns</SheetTitle>
            <SheetDescription>{description}</SheetDescription>
          </SheetHeader>
          <div className="db-controls space-y-6 p-5">
            <fieldset disabled={!editable} className="space-y-1">
              <legend className="mb-2 type-label">Totals</legend>
              {properties.map((p) => (
                <div key={p.id} className="flex min-h-8 items-center gap-3 text-sm">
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
            <label className="flex min-h-8 items-center gap-3 text-sm">
              <span className="flex-1">Frozen columns</span>
              <Input
                disabled={!editable}
                type="number"
                min={0}
                max={visible.length}
                className="w-20"
                aria-label="Frozen columns"
                value={config.frozen ?? 1}
                onChange={(e) => change({ ...config, frozen: Number(e.target.value) })}
              />
            </label>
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
function PropertiesList({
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
    <fieldset disabled={!editable} className="db-property-list">
      {shownProperties.map((p, index) => (
        <div key={p.id} className="db-property-item">
          <Hint label={visible.length === 1 ? 'One property stays visible' : `Hide ${p.name}`}>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={`Hide ${p.name}`}
              disabled={visible.length === 1}
              onClick={() => setVisible(visible.filter((id) => id !== p.id))}
            >
              <Eye />
            </Button>
          </Hint>
          <span className="min-w-0 flex-1 truncate">{p.name}</span>
          <Hint label={`Move ${p.name} up`}>
            <Button
              variant="ghost"
              size="icon-xs"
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
          </Hint>
          <Hint label={`Move ${p.name} down`}>
            <Button
              variant="ghost"
              size="icon-xs"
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
          </Hint>
        </div>
      ))}
      {hiddenProperties.map((p) => (
        <div key={p.id} className="db-property-item text-subtle-foreground">
          <Hint label={`Show ${p.name}`}>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={`Show ${p.name}`}
              onClick={() => setVisible([...visible, p.id])}
            >
              <EyeOff />
            </Button>
          </Hint>
          <span className="min-w-0 flex-1 truncate">{p.name}</span>
        </div>
      ))}
      {onAdd && (
        <Button variant="ghost" size="sm" className="self-start" onClick={onAdd}>
          <Plus />
          Add property
        </Button>
      )}
    </fieldset>
  );
}

/** A board's, gallery's, calendar's or timeline's own settings, at the top of Display. A table or list has none. */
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
    <DisplayRow label={label}>
      <OptionSelect
        size="sm"
        aria-label={label}
        className="w-32"
        disabled={!editable}
        value={String(settings[key] ?? fallback)}
        onChange={(value) => change({ ...config, settings: { ...settings, [key]: value || undefined } })}
        options={[
          { value: '', label: key === 'swimlane' ? 'None' : key === 'endDateProperty' ? 'Date range' : 'Automatic' },
          ...choices.map((choice) => ({ value: choice.id, label: choice.name })),
        ]}
      />
    </DisplayRow>
  );
  const toggle = (label: string, checked: boolean, set: (checked: boolean) => void) =>
    editable ? <DisplaySwitch label={label} checked={checked} onCheckedChange={set} /> : null;
  const dates = properties.filter((p) => p.type === 'date');
  if (!['board', 'gallery', 'calendar', 'timeline'].includes(type)) return null;
  return (
    <DisplaySection label="Layout">
      {type === 'board' && (
        <>
          {select(
            'swimlane',
            'Swimlanes',
            properties.filter((p) => ['select', 'status', 'person'].includes(p.type) && p.id !== config.groupBy),
          )}
          {toggle(
            'Show empty unassigned group',
            (settings as typeof settings & { showEmptyGroups?: boolean }).showEmptyGroups ?? false,
            (checked) =>
              change({ ...config, settings: { ...settings, showEmptyGroups: checked } as ViewConfig['settings'] }),
          )}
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
            'Zoom',
            ['day', 'week', 'month', 'quarter'].map((id) => ({ id, name: id[0].toUpperCase() + id.slice(1) })),
            'day',
          )}
          {select(
            'endDateProperty',
            'End date',
            dates.filter((p) => p.id !== (settings.dateProperty ?? dates[0]?.id)),
          )}
          {toggle('Show properties', settings.timelineTable !== false, (checked) =>
            change({ ...config, settings: { ...settings, timelineTable: checked } }),
          )}
        </>
      )}
    </DisplaySection>
  );
}
