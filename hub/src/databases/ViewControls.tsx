import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from '@/components/ui/sheet';
import { automatic, filterOps, parseCell, type Filter, type Property, type ViewConfig } from '../../shared/databases';

function FilterEditor({
  filter,
  properties,
  change,
  remove,
  depth = 0,
}: {
  filter: Filter;
  properties: Property[];
  change: (filter: Filter) => void;
  remove?: () => void;
  depth?: number;
}) {
  if (filter.op === 'and' || filter.op === 'or')
    return (
      <div className="rounded-md border p-3 space-y-2">
        <div className="flex gap-2 items-center">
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
    <div className="flex flex-wrap items-center gap-2">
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
      {!['empty', 'not_empty'].includes(leaf.op) && (
        <input
          className="min-w-24 flex-1 rounded border bg-background px-2 py-1"
          aria-label="Filter value"
          defaultValue={typeof leaf.value === 'object' ? JSON.stringify(leaf.value) : String(leaf.value ?? '')}
          key={`${property.id}:${leaf.op}`}
          onBlur={(e) => {
            try {
              const value = ['contains', 'not_contains'].includes(leaf.op)
                ? e.target.value
                : automatic(property.type)
                  ? ['created_time', 'edited_time'].includes(property.type)
                    ? Number(e.target.value)
                    : e.target.value
                  : parseCell(e.target.value, property);
              change({ ...leaf, value });
            } catch {
              /* Invalid input stays visible for correction. */
            }
          }}
        />
      )}
      <button aria-label="Remove condition" onClick={remove}>
        ×
      </button>
    </div>
  );
}
export function ViewControls({
  properties,
  config,
  change,
  editable,
  search,
  setSearch,
}: {
  properties: Property[];
  config: ViewConfig;
  change: (config: ViewConfig) => void;
  editable: boolean;
  search: string;
  setSearch: (search: string) => void;
}) {
  const [panel, setPanel] = useState(false);
  const visible = config.visibleProperties ?? properties.map((p) => p.id);
  return (
    <>
      <Input
        aria-label="Search this database"
        placeholder="Search this database"
        className="max-w-xs min-w-32"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
      />
      <Button variant="outline" size="sm" onClick={() => setPanel(true)}>
        View options
      </Button>
      <Sheet open={panel} onOpenChange={setPanel}>
        <SheetContent className="w-full! max-w-xl! overflow-y-auto">
          <SheetHeader>
            <SheetTitle>View options</SheetTitle>
            <SheetDescription>Shared with everyone who can see this database.</SheetDescription>
          </SheetHeader>
          <div className="space-y-6 p-5 db-controls">
            <fieldset disabled={!editable} className="space-y-3">
              <legend className="mb-2 font-medium">Filters</legend>
              <FilterEditor
                filter={config.filters ?? { op: 'and', filters: [] }}
                properties={properties}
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
                      {p.type === 'number' &&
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
