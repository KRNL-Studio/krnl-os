import { useRef, useState, type ReactNode } from 'react';
import {
  ListFilter,
  ArrowDownWideNarrow,
  Columns3,
  Eye,
  EyeOff,
  ChevronDown,
  ChevronUp,
  Group,
  Plus,
  Search,
  Settings2,
  MoreHorizontal,
  X,
} from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from '@/components/ui/dropdown-menu';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import {
  completeCondition,
  kindOf,
  needsValue,
  textFor,
  textTypes,
  valueFromText,
  type FilterSet,
  type Leaf,
} from './filterRules';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from '@/components/ui/sheet';
import {
  filterOps,
  resultType,
  type Filter,
  type Property,
  type ViewConfig,
  type ViewType,
} from '../../shared/databases';

function ConditionRow({
  filter,
  properties,
  members,
  change,
  remove,
}: {
  filter: Leaf;
  properties: Property[];
  members: { id: string; name: string }[];
  change: (filter: Leaf) => void;
  remove: () => void;
}) {
  const property = properties.find((p) => p.id === filter.propertyId) ?? properties[0];
  const kind = kindOf(property);
  const committed = JSON.stringify(filter);
  // Local draft: an in-progress condition is shown here and only reaches the view when it is complete.
  const [draft, setDraft] = useState<Leaf>(filter);
  const [text, setText] = useState(() => textFor(filter.value, property));
  const [synced, setSynced] = useState(committed);
  const [invalid, setInvalid] = useState(false);
  if (synced !== committed) {
    setSynced(committed);
    setDraft(filter);
    setText(textFor(filter.value, property));
    setInvalid(false);
  }
  const commit = (next: Leaf) => {
    setDraft(next);
    if (completeCondition(next, property)) {
      setInvalid(false);
      change(next);
    }
  };
  const operators = filterOps.filter(
    (op) => !['contains', 'not_contains'].includes(op) || textTypes.includes(property.type),
  );
  const values = draft.value;
  return (
    <div className="db-condition" data-invalid={invalid || undefined}>
      <select
        aria-label="Filter property"
        value={property.id}
        onChange={(e) => commit({ propertyId: e.target.value, op: 'not_empty' })}
      >
        {properties.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name}
          </option>
        ))}
      </select>
      <select
        aria-label="Filter condition"
        value={draft.op}
        onChange={(e) => {
          const op = e.target.value as Leaf['op'];
          const next = {
            ...draft,
            op,
            value: needsValue(op) ? (draft.op === op ? draft.value : undefined) : undefined,
          };
          setText(needsValue(op) ? textFor(next.value, property) : '');
          commit(next);
        }}
      >
        {operators.map((op) => (
          <option key={op} value={op}>
            {op.replace(/_/g, ' ')}
          </option>
        ))}
      </select>
      {needsValue(draft.op) &&
        (kind === 'choice' ? (
          <select
            aria-label="Filter value"
            value={typeof values === 'string' ? values : Array.isArray(values) ? (values[0] ?? '') : ''}
            onChange={(e) =>
              commit({
                ...draft,
                value:
                  ['person', 'multi_select'].includes(property.type) && !draft.op.includes('contains')
                    ? [e.target.value]
                    : e.target.value,
              })
            }
          >
            <option value="">Choose a value</option>
            {(['person', 'created_by', 'edited_by'].includes(property.type)
              ? members
              : (property.settings?.options ?? [])
            ).map((o) => (
              <option key={o.id} value={o.id}>
                {o.name}
              </option>
            ))}
          </select>
        ) : kind === 'bool' ? (
          <select
            aria-label="Filter value"
            value={values === false ? 'no' : 'yes'}
            onChange={(e) => commit({ ...draft, value: e.target.value === 'yes' })}
          >
            <option value="yes">Yes</option>
            <option value="no">No</option>
          </select>
        ) : (
          <Input
            className="h-8 min-w-28 flex-1"
            aria-label="Filter value"
            aria-invalid={invalid || undefined}
            type={kind === 'date' || kind === 'time' ? 'date' : kind === 'number' ? 'number' : 'text'}
            placeholder={kind === 'number' ? 'Number' : kind === 'text' ? 'Value' : undefined}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onBlur={() => {
              const value = valueFromText(text, property, draft.op);
              if (value === undefined) {
                setInvalid(text.trim() !== '');
                return;
              }
              commit({ ...draft, value });
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur();
            }}
          />
        ))}
      <Button variant="ghost" size="icon-sm" aria-label="Remove condition" onClick={remove}>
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
  members: { id: string; name: string }[];
  change: (filter: FilterSet) => void;
  remove?: () => void;
  depth?: number;
}) {
  return (
    <div className={`db-filter-group ${depth ? 'db-filter-group-nested' : ''}`}>
      <div className="flex items-center gap-2 text-sm">
        <select
          aria-label={depth ? 'Group match' : 'Match'}
          value={filter.op}
          onChange={(e) => change({ ...filter, op: e.target.value as 'and' | 'or' })}
        >
          <option value="and">All of these</option>
          <option value="or">Any of these</option>
        </select>
        {remove && (
          <Button variant="ghost" size="sm" className="ml-auto" aria-label="Remove group" onClick={remove}>
            <X />
            Remove group
          </Button>
        )}
      </div>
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
          onClick={() =>
            change({
              ...filter,
              filters: [...filter.filters, { propertyId: properties[0].id, op: 'not_empty' }],
            })
          }
        >
          <Plus />
          Add condition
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

/** A toolbar button that opens a panel next to it. Shows a count when the panel has settings in use. */
function PanelButton({
  label,
  icon,
  count = 0,
  children,
  align = 'start',
}: {
  label: string;
  icon: ReactNode;
  count?: number;
  children: ReactNode;
  align?: 'start' | 'end';
}) {
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button variant="ghost" size="sm" aria-label={label} className={count ? 'text-accent-500' : undefined} />
        }
      >
        {icon}
        <span className="hidden sm:inline">{label}</span>
        {count > 0 && <span className="db-count-badge tabular-nums">{count}</span>}
      </PopoverTrigger>
      <PopoverContent align={align} className="db-panel w-[min(28rem,calc(100vw-2rem))] p-0">
        {children}
      </PopoverContent>
    </Popover>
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
  trailing,
  description = 'Shared with everyone who can see this database.',
}: {
  type?: ViewType;
  actions?: ReactNode;
  trailing?: ReactNode;
  description?: string;
  properties: Property[];
  members: { id: string; name: string }[];
  config: ViewConfig;
  change: (config: ViewConfig) => void;
  editable: boolean;
  search: string;
  setSearch: (search: string) => void;
}) {
  const [panel, setPanel] = useState<string | null>(null);
  const [searching, setSearching] = useState(!!search);
  const searchButton = useRef<HTMLButtonElement>(null);
  const visible = config.visibleProperties ?? properties.map((p) => p.id);
  const filterCount = countConditions(config.filters);
  const group = properties.find((p) => p.id === config.groupBy);
  const filter = config.filters ?? { op: 'and', filters: [] };
  return (
    <>
      {searching && (
        <Input
          autoFocus
          aria-label="Search this database"
          placeholder="Search…"
          className="db-search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              setSearch('');
              setSearching(false);
              searchButton.current?.focus();
            }
          }}
        />
      )}
      <PanelButton label="Filter" icon={<ListFilter />} count={filterCount}>
        <div className="space-y-3 p-3">
          <p className="text-sm font-medium">Filter</p>
          {filterCount === 0 && <p className="text-sm text-muted-foreground">No filters. Every row is shown.</p>}
          <fieldset disabled={!editable}>
            <FilterGroup
              filter={filter as FilterSet}
              properties={properties}
              members={members}
              change={(next) => change({ ...config, filters: next.filters.length ? next : undefined })}
            />
          </fieldset>
          {filterCount > 0 && (
            <Button variant="ghost" size="sm" onClick={() => change({ ...config, filters: undefined })}>
              Clear filters
            </Button>
          )}
        </div>
      </PanelButton>
      <PanelButton label="Sort" icon={<ArrowDownWideNarrow />} count={config.sorts?.length ?? 0}>
        <div className="space-y-3 p-3">
          <p className="text-sm font-medium">Sort</p>
          {(config.sorts ?? []).length === 0 && <p className="text-sm text-muted-foreground">Rows keep their order.</p>}
          <fieldset disabled={!editable} className="space-y-2">
            {(config.sorts ?? []).map((sort, i) => (
              <div className="flex items-center gap-2" key={i}>
                <select
                  aria-label={`Sort ${i + 1} property`}
                  value={sort.propertyId}
                  onChange={(e) =>
                    change({
                      ...config,
                      sorts: config.sorts?.map((s, j) => (j === i ? { ...s, propertyId: e.target.value } : s)),
                    })
                  }
                >
                  {properties.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
                <select
                  aria-label={`Sort ${i + 1} direction`}
                  value={sort.direction}
                  onChange={(e) =>
                    change({
                      ...config,
                      sorts: config.sorts?.map((s, j) =>
                        j === i ? { ...s, direction: e.target.value as 'asc' | 'desc' } : s,
                      ),
                    })
                  }
                >
                  <option value="asc">Ascending</option>
                  <option value="desc">Descending</option>
                </select>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Remove sort"
                  onClick={() => change({ ...config, sorts: config.sorts?.filter((_, j) => j !== i) })}
                >
                  <X />
                </Button>
              </div>
            ))}
            {(config.sorts?.length ?? 0) < 10 && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() =>
                  change({
                    ...config,
                    sorts: [...(config.sorts ?? []), { propertyId: properties[0].id, direction: 'asc' }],
                  })
                }
              >
                <Plus />
                Add sort
              </Button>
            )}
          </fieldset>
        </div>
      </PanelButton>
      <PanelButton label="Group" icon={<Group />} count={group ? 1 : 0}>
        <div className="space-y-3 p-3">
          <p className="text-sm font-medium">Group by</p>
          <fieldset disabled={!editable}>
            <select
              aria-label="Group by"
              className="w-full"
              value={config.groupBy ?? ''}
              onChange={(e) => change({ ...config, groupBy: e.target.value || undefined })}
            >
              <option value="">None</option>
              {properties.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </fieldset>
        </div>
      </PanelButton>
      <PanelButton label="Properties" icon={<Columns3 />} count={0}>
        <PropertiesPanel
          properties={properties}
          config={config}
          change={change}
          editable={editable}
          visible={visible}
        />
      </PanelButton>
      <Button
        variant="ghost"
        size="icon-sm"
        ref={searchButton}
        aria-label="Search"
        title="Search"
        aria-expanded={searching}
        onClick={() => setSearching(!searching)}
      >
        <Search />
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={<Button variant="ghost" size="icon-sm" />}
          aria-label="Database actions"
          title="Database actions"
        >
          <MoreHorizontal />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-56">
          <DropdownMenuItem onClick={() => setPanel('View settings')}>
            <Settings2 />
            View settings
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          {actions}
        </DropdownMenuContent>
      </DropdownMenu>
      {trailing}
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
                <fieldset disabled={!editable}>
                  <legend className="mb-2 font-medium">Calculate</legend>
                  <div className="space-y-2">
                    {properties.map((p) => (
                      <div key={p.id} className="flex items-center gap-2">
                        <span className="flex-1 truncate">{p.name}</span>
                        <select
                          aria-label={`Total for ${p.name}`}
                          value={config.totals?.[p.id] ?? ''}
                          onChange={(e) => {
                            const totals = { ...config.totals };
                            if (e.target.value) totals[p.id] = e.target.value as 'sum';
                            else delete totals[p.id];
                            change({ ...config, totals });
                          }}
                        >
                          <option value="">No total</option>
                          <option value="count">Count</option>
                          {resultType(p) === 'number' &&
                            ['sum', 'average', 'min', 'max'].map((v) => (
                              <option key={v} value={v}>
                                {v}
                              </option>
                            ))}
                        </select>
                      </div>
                    ))}
                  </div>
                </fieldset>
                <label className="flex gap-2 items-center">
                  Freeze columns
                  <input
                    disabled={!editable}
                    type="number"
                    min={0}
                    max={visible.length}
                    className="w-16 rounded border p-1"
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
}: {
  properties: Property[];
  config: ViewConfig;
  change: (config: ViewConfig) => void;
  editable: boolean;
  visible: string[];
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
    <label className="flex items-center justify-between gap-3 text-base">
      {label}
      <select
        aria-label={label}
        value={String(settings[key] ?? fallback)}
        onChange={(e) => change({ ...config, settings: { ...settings, [key]: e.target.value || undefined } })}
      >
        <option value="">{key === 'swimlane' ? 'None' : key === 'endDateProperty' ? 'Date range' : 'Automatic'}</option>
        {choices.map((choice) => (
          <option key={choice.id} value={choice.id}>
            {choice.name}
          </option>
        ))}
      </select>
    </label>
  );
  const dates = properties.filter((p) => p.type === 'date');
  return (
    <fieldset disabled={!editable} className="space-y-3">
      <legend className="font-medium mb-3">Layout · {type[0].toUpperCase() + type.slice(1)}</legend>
      {type === 'board' && (
        <>
          {select(
            'swimlane',
            'Swimlanes',
            properties.filter((p) => ['select', 'status', 'person'].includes(p.type) && p.id !== config.groupBy),
          )}
          <label className="flex items-center gap-2 text-base">
            <input
              type="checkbox"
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
          <label className="flex items-center gap-2 text-base">
            <input
              type="checkbox"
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
