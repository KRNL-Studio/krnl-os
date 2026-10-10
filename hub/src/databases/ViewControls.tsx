import { useState, useRef, type ReactNode } from 'react';
import { ListFilter, ArrowDownWideNarrow, Search, MoreHorizontal, Settings2 } from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from '@/components/ui/dropdown-menu';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from '@/components/ui/sheet';
import {
  automatic,
  computed,
  resultType,
  displayValue,
  filterOps,
  parseCell,
  type Filter,
  type Property,
  type ViewConfig,
} from '../../shared/databases';

function FilterEditor({
  filter,
  properties,
  members,
  change,
  remove,
  depth = 0,
}: {
  filter: Filter;
  description?: string;
  properties: Property[];
  members: { id: string; name: string }[];
  change: (filter: Filter) => void;
  remove?: () => void;
  depth?: number;
}) {
  if (filter.op === 'and' || filter.op === 'or')
    return (
      <div className="rounded-md border p-3 space-y-2">
        <div className="flex flex-wrap gap-2 items-center">
          <select
            aria-label="Filter group"
            value={filter.op}
            onChange={(e) => change({ ...filter, op: e.target.value as 'and' | 'or' })}
          >
            <option value="and">All conditions</option>
            <option value="or">Any condition</option>
          </select>
          {remove && (
            <button aria-label="Remove group" onClick={remove}>
              ×
            </button>
          )}
        </div>
        {filter.filters.map((f, i) => (
          <FilterEditor
            key={i}
            filter={f}
            properties={properties}
            members={members}
            depth={depth + 1}
            change={(next) => change({ ...filter, filters: filter.filters.map((f, j) => (j === i ? next : f)) })}
            remove={() => change({ ...filter, filters: filter.filters.filter((_, j) => j !== i) })}
          />
        ))}
        <div className="flex gap-2">
          <Button
            size="sm"
            variant="ghost"
            onClick={() =>
              change({
                ...filter,
                filters: [...filter.filters, { propertyId: properties[0].id, op: 'contains', value: '' }],
              })
            }
          >
            Add condition
          </Button>
          {depth < 7 && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => change({ ...filter, filters: [...filter.filters, { op: 'or', filters: [] }] })}
            >
              Add group
            </Button>
          )}
        </div>
      </div>
    );
  const leaf = filter as Exclude<Filter, { filters: Filter[] }>;
  const property = properties.find((p) => p.id === leaf.propertyId) ?? properties[0];
  return (
    <div className="db-filter-condition flex flex-wrap items-center gap-2">
      <select
        aria-label="Filter property"
        value={property.id}
        onChange={(e) => change({ propertyId: e.target.value, op: 'not_empty' })}
      >
        {properties.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name}
          </option>
        ))}
      </select>
      <select
        aria-label="Filter condition"
        value={leaf.op}
        onChange={(e) =>
          change({
            ...leaf,
            op: e.target.value as typeof leaf.op,
            value: ['number', 'created_time', 'edited_time'].includes(property.type)
              ? 0
              : property.type === 'checkbox'
                ? true
                : '',
          })
        }
      >
        {filterOps
          .filter(
            (op) =>
              !['contains', 'not_contains'].includes(op) ||
              ['title', 'text', 'url', 'email', 'phone', 'multi_select', 'person', 'files', 'unique_id'].includes(
                property.type,
              ),
          )
          .map((op) => (
            <option key={op} value={op}>
              {op.replace(/_/g, ' ')}
            </option>
          ))}
      </select>
      {!['empty', 'not_empty'].includes(leaf.op) &&
        (['select', 'status', 'multi_select', 'person', 'created_by', 'edited_by'].includes(property.type) ? (
          <select
            aria-label="Filter value"
            value={typeof leaf.value === 'string' ? leaf.value : Array.isArray(leaf.value) ? (leaf.value[0] ?? '') : ''}
            onChange={(e) =>
              change({
                ...leaf,
                value:
                  ['person', 'multi_select'].includes(property.type) && !leaf.op.includes('contains')
                    ? [e.target.value]
                    : e.target.value,
              })
            }
          >
            <option value="">Choose value</option>
            {(['person', 'created_by', 'edited_by'].includes(property.type)
              ? members
              : (property.settings?.options ?? [])
            ).map((o) => (
              <option key={o.id} value={o.id}>
                {o.name}
              </option>
            ))}
          </select>
        ) : property.type === 'checkbox' ? (
          <select
            aria-label="Filter value"
            value={leaf.value === true ? 'yes' : 'no'}
            onChange={(e) => change({ ...leaf, value: e.target.value === 'yes' })}
          >
            <option value="yes">Yes</option>
            <option value="no">No</option>
          </select>
        ) : (
          <input
            className="min-w-24 flex-1 rounded border bg-background px-2 py-1"
            aria-label="Filter value"
            type={['date', 'created_time', 'edited_time'].includes(resultType(property)) ? 'date' : 'text'}
            defaultValue={
              resultType(property) === 'date' &&
              leaf.value &&
              typeof leaf.value === 'object' &&
              !Array.isArray(leaf.value)
                ? leaf.value.start.slice(0, 10)
                : ['created_time', 'edited_time'].includes(property.type) && typeof leaf.value === 'number'
                  ? new Date(leaf.value).toISOString().slice(0, 10)
                  : displayValue(leaf.value, property)
            }
            key={`${property.id}:${leaf.op}`}
            onBlur={(e) => {
              try {
                const value = leaf.op.includes('contains')
                  ? e.target.value
                  : automatic(property.type) && !computed(property.type)
                    ? ['created_time', 'edited_time'].includes(property.type)
                      ? new Date(e.target.value).getTime()
                      : e.target.value
                    : parseCell(e.target.value, property);
                change({ ...leaf, value });
              } catch {
                /* Leave invalid input for correction. */
              }
            }}
          />
        ))}
      <button aria-label="Remove condition" onClick={remove}>
        ×
      </button>
    </div>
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
  description = 'Shared with everyone who can see this database.',
}: {
  type?: import('../../shared/databases').ViewType;
  actions?: ReactNode;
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
  const [searching, setSearching] = useState(false);
  const searchButton = useRef<HTMLButtonElement>(null);
  const visible = config.visibleProperties ?? properties.map((p) => p.id);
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
      <Button variant="ghost" size="sm" aria-label="Filter" title="Filter" onClick={() => setPanel('Filter')}>
        <ListFilter />
        <span className="hidden sm:inline">Filter</span>
      </Button>
      <Button variant="ghost" size="sm" aria-label="Sort" title="Sort" onClick={() => setPanel('Sort')}>
        <ArrowDownWideNarrow />
        <span className="hidden sm:inline">Sort</span>
      </Button>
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
              <LayoutSettings type={type} properties={properties} config={config} change={change} editable={editable} />
            )}
            <fieldset disabled={!editable} className="space-y-3">
              <legend className="mb-2 font-medium">Filters</legend>
              <FilterEditor
                filter={config.filters ?? { op: 'and', filters: [] }}
                properties={properties}
                members={members}
                change={(filters) => change({ ...config, filters })}
              />
            </fieldset>
            <fieldset disabled={!editable}>
              <legend className="mb-2 font-medium">Sort</legend>
              <div className="space-y-2">
                {(config.sorts ?? []).map((sort, i) => (
                  <div className="flex gap-2" key={i}>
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
                    <button
                      aria-label="Remove sort"
                      onClick={() => change({ ...config, sorts: config.sorts?.filter((_, j) => j !== i) })}
                    >
                      ×
                    </button>
                  </div>
                ))}
              </div>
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
                  Add sort
                </Button>
              )}
            </fieldset>
            <label className="flex gap-2 items-center">
              Group by
              <select
                aria-label="Group by"
                disabled={!editable}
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
            </label>
            <fieldset disabled={!editable}>
              <legend className="mb-2 font-medium">Properties</legend>
              <div className="space-y-2">
                {properties.map((p) => (
                  <div key={p.id} className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      id={`visible-${p.id}`}
                      checked={visible.includes(p.id)}
                      onChange={(e) =>
                        change({
                          ...config,
                          visibleProperties: e.target.checked
                            ? [...visible, p.id]
                            : visible.filter((id) => id !== p.id),
                        })
                      }
                    />
                    <label className="flex-1" htmlFor={`visible-${p.id}`}>
                      {p.name}
                    </label>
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
          </div>
        </SheetContent>
      </Sheet>
    </>
  );
}

function LayoutSettings({
  type,
  properties,
  config,
  change,
  editable,
}: {
  type: import('../../shared/databases').ViewType;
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
