import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from 'convex/react';
import {
  DndContext,
  PointerSensor,
  KeyboardSensor,
  useSensor,
  useSensors,
  useDroppable,
  useDraggable,
  DragOverlay,
  closestCorners,
  type DragEndEvent,
} from '@dnd-kit/core';
import {
  SortableContext,
  useSortable,
  verticalListSortingStrategy,
  sortableKeyboardCoordinates,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { useVirtualizer } from '@tanstack/react-virtual';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Timeline } from './Timeline';
import { Cell } from './Cell';
import { nestedRows } from '../../shared/databaseHierarchy';
import { SubitemToggle, RowMenu } from './Subitems';
import { useRows } from './useRows';
import { Button } from '@/components/ui/button';
import { Badge, type BadgeTone } from '@/components/ui/badge';
import { useIsMobile } from '@/hooks/use-mobile';
import { optionHex, optionTone } from './optionTone';
import { presentValue } from './presentation';
import { boardMove, calendarDays, onDay, reschedule } from '../../shared/databaseViews';
import {
  displayValue,
  groupId,
  groupLabel,
  type CellValue,
  type DatabaseRow,
  type Property,
  type Values,
  type ViewConfig,
  type ViewRequest,
  type ViewResult,
  type ViewType,
} from '../../shared/databases';
import { glideTo } from '@/lib/motion';
import { plural } from '@/lib/selection';

export type ViewProps = {
  offset?: number;
  loading?: boolean;
  hasMore?: boolean;
  loadMore?: () => void;
  loadPrevious?: () => void;

  add?: (values: Values) => void;
  hiddenGroups?: Set<string>;
  upload?: (row: DatabaseRow, property: Property, files: File[]) => void;
  type: ViewType;
  rows: DatabaseRow[];
  properties: Property[];
  allProperties: Property[];
  config: ViewConfig;
  metadata: ViewResult;
  members: { id: string; name: string }[];
  editable: boolean;
  request: ViewRequest;
  databaseId: Id<'databases'>;
  anchor: string;
  setAnchor: (day: string) => void;
  change: (config: ViewConfig) => void;
  edit: (row: DatabaseRow, values: Values, order?: number) => void;
  open: (row: DatabaseRow) => void;
};
function Fields({ row, props, only }: { row: DatabaseRow; props: ViewProps; only?: Property[] }) {
  return (
    <div className="space-y-1">
      {(only ?? props.properties)
        .filter((p) => p.type !== 'title')
        .map((p) => (
          <div key={p.id} className="flex gap-2 items-center text-xs min-w-0">
            <span className="text-muted-foreground w-20 shrink-0 break-words" title={p.name}>
              {p.name}
            </span>
            <Cell
              property={p}
              value={row.values[p.id]}
              relations={row.relations?.[p.id]}
              error={row.computedErrors?.[p.id]}
              editable={props.editable}
              members={props.members}
              commit={(value) => props.edit(row, { [p.id]: value })}
              open={() => props.open(row)}
              upload={props.upload ? (files) => props.upload!(row, p, files) : undefined}
            />
          </div>
        ))}
    </div>
  );
}
function title(row: DatabaseRow, props: ViewProps) {
  return displayValue(row.values[props.allProperties.find((p) => p.type === 'title')!.id]) || 'Untitled';
}
function Cover({ row, property }: { row: DatabaseRow; property?: Property }) {
  const page = useQuery(api.docs.get, row.pageId ? { docId: row.pageId as Id<'docs'> } : 'skip');
  const first = /!\[[^\]]*\]\(([^\s)]+)/.exec(page?.doc.markdown ?? '')?.[1];
  const values = property ? row.values[property.id] : undefined;
  const id = Array.isArray(values) ? values[0] : first?.match(/^atlas:\/\/file\/([a-zA-Z0-9_-]+)$/)?.[1];
  const attachment = useQuery(api.filesAccess.read, id ? { storageId: id as Id<'_storage'> } : 'skip');
  const src = attachment?.contentType?.startsWith('image/')
    ? attachment.url
    : first && /^https?:\/\//.test(first)
      ? first
      : undefined;
  return src ? <img src={src} alt="" loading="lazy" className="w-full h-36 object-cover rounded-t-lg" /> : null;
}
/** A gallery card: cover, a band in the status colour, the title, four key properties and the owner. */
function GalleryCard({ row, props }: { row: DatabaseRow; props: ViewProps }) {
  const status = props.allProperties.find((p) => p.type === 'status');
  const owner = props.allProperties.find((p) => p.type === 'person');
  const cover = props.allProperties.find((p) => p.id === props.config.settings?.coverProperty);
  const statusValue = status ? row.values[status.id] : undefined;
  const color = status
    ? optionHex(status.settings?.options?.find((o) => o.id === statusValue)?.color)
    : '#8a8496';
  const keyProperties = props.properties.filter((p) => p.type !== 'title' && p !== owner).slice(0, 4);
  const ownerValue = owner ? row.values[owner.id] : undefined;
  const ownerId = Array.isArray(ownerValue) ? ownerValue[0] : ownerValue;
  const ownerName = typeof ownerId === 'string' ? (props.members.find((m) => m.id === ownerId)?.name ?? 'Member') : '';
  return (
    <article className="flex min-w-0 flex-col overflow-hidden rounded-lg border">
      {cover && <Cover row={row} property={cover} />}
      <div className="h-1.5 shrink-0" style={{ background: color }} aria-hidden />
      <div className="flex-1 space-y-3 p-3">
        <button className="text-left font-medium" onClick={() => props.open(row)}>
          {title(row, props)}
        </button>
        <Fields row={row} props={props} only={keyProperties} />
      </div>
      {owner && (
        <footer className="flex items-center gap-2 border-t px-3 py-2 text-xs text-muted-foreground">
          <span
            aria-hidden
            className="grid size-5 place-items-center rounded-full bg-muted text-3xs font-medium text-foreground"
          >
            {ownerName ? ownerName.slice(0, 1).toUpperCase() : '–'}
          </span>
          <span className="truncate">{ownerName || 'No owner'}</span>
        </footer>
      )}
    </article>
  );
}

function VirtualCards(props: ViewProps) {
  const scroll = useRef<HTMLDivElement>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const group = props.allProperties.find((p) => p.id === props.config.groupBy);
  const [collapsedItems, setCollapsedItems] = useState<Set<string>>(new Set());
  const shown = props.type === 'list' ? nestedRows(props.rows, collapsedItems) : props.rows;
  const rows = shown.filter((r) => r.contextOnly || !collapsed.has(groupId(r.values[group?.id ?? ''])));
  const gallery = props.type === 'gallery';
  const sizes = { small: 180, medium: 260, large: 360 };
  const size = sizes[props.config.settings?.cardSize ?? 'medium'];
  const [width, setWidth] = useState(900);
  useEffect(() => {
    const element = scroll.current;
    if (!element) return;
    const observer = new ResizeObserver((entries) => setWidth(entries[0].contentRect.width));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const columns = gallery ? Math.max(1, Math.floor(width / (size + 16))) : 1;
  // Atlas does not enable React Compiler; Virtual maintains its own measurements.
  // eslint-disable-next-line react-hooks/incompatible-library
  const virtual = useVirtualizer({
    count: Math.ceil(rows.length / columns),
    getScrollElement: () => scroll.current,
    estimateSize: () => (gallery ? 130 + props.properties.length * 28 : width < 640 ? 104 : 64),
    overscan: 5,
  });
  // Cards remain bounded by the live page cache; list rows are virtualized individually.
  return (
    <>
      <div className="mb-2 flex flex-wrap gap-2">
        {group &&
          props.metadata.groups.map((g) => {
            const key = groupId(g.value);
            return (
              <button
                key={key}
                className="rounded border px-2 py-1 text-xs"
                onClick={() =>
                  setCollapsed((old) => {
                    const next = new Set(old);
                    if (next.has(key)) next.delete(key);
                    else next.add(key);
                    return next;
                  })
                }
              >
                {collapsed.has(key) ? '▸' : '▾'} {groupLabel(g.value, group) || 'Empty'} · {g.count}
              </button>
            );
          })}
        {props.metadata.groupsTruncated && (
          <span className="text-xs text-muted-foreground">
            +{(props.metadata.groupsTotal - props.metadata.groups.length).toLocaleString('en-IN')} more groups
          </span>
        )}
      </div>
      {props.editable && props.add && (
        <Button size="sm" variant="ghost" onClick={() => props.add!({})}>
          + New
        </Button>
      )}
      <div ref={scroll} className="db-card-scroll">
        {gallery ? (
          <div style={{ height: virtual.getTotalSize(), position: 'relative' }}>
            {virtual.getVirtualItems().map((v) => (
              <div
                key={v.index}
                ref={virtual.measureElement}
                data-index={v.index}
                className="absolute left-0 right-0 grid gap-4 pb-4"
                style={{ top: v.start, gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
              >
                {rows.slice(v.index * columns, (v.index + 1) * columns).map((row) => (
                  <GalleryCard key={row._id} row={row} props={props} />
                ))}
              </div>
            ))}
          </div>
        ) : (
          <div style={{ height: virtual.getTotalSize(), position: 'relative' }}>
            {virtual.getVirtualItems().map((v) => {
              const row = rows[v.index];
              return (
                <div
                  key={row._id}
                  ref={virtual.measureElement}
                  data-index={v.index}
                  className="db-list-row absolute left-0 right-0 flex items-center gap-4 border-b px-3"
                  style={{ top: v.start, height: v.size, opacity: row.contextOnly ? 0.5 : 1 }}
                >
                  <SubitemToggle
                    row={row}
                    collapsed={collapsedItems.has(row._id)}
                    toggle={() =>
                      setCollapsedItems((old) => {
                        const next = new Set(old);
                        if (next.has(row._id)) next.delete(row._id);
                        else next.add(row._id);
                        return next;
                      })
                    }
                  />
                  {props.editable && <RowMenu databaseId={props.databaseId} row={row} />}
                  <button
                    className="font-medium text-base min-w-20 flex-1 text-left truncate"
                    title={title(row, props)}
                    onClick={() => props.open(row)}
                  >
                    {title(row, props)}
                  </button>
                  <div className="db-list-properties flex items-center gap-4 max-w-[65%] overflow-x-auto">
                    {props.properties
                      .filter((p) => p.type !== 'title')
                      .map((p) => (
                        <div className="min-w-24 max-w-48 text-xs" key={p.id}>
                          <span className="hidden truncate text-muted-foreground max-sm:block">{p.name}</span>
                          <Cell
                            property={p}
                            value={row.values[p.id]}
                            relations={row.relations?.[p.id]}
                            error={row.computedErrors?.[p.id]}
                            editable={props.editable}
                            members={props.members}
                            commit={(value) => props.edit(row, { [p.id]: value })}
                            open={() => props.open(row)}
                            upload={props.upload ? (files) => props.upload!(row, p, files) : undefined}
                          />
                        </div>
                      ))}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </>
  );
}
function BoardCard({
  row,
  props,
  column,
  lane,
}: {
  row: DatabaseRow;
  props: ViewProps;
  column: CellValue;
  lane: CellValue;
}) {
  const { setNodeRef, transform, transition, isDragging, attributes, listeners } = useSortable({
    id: row._id,
    data: { column, lane },
    disabled: !props.editable,
  });
  return (
    <article
      ref={setNodeRef}
      style={{
        transform: CSS.Transform.toString(transform),
        transition: transition,
        opacity: isDragging ? 0.3 : 1,
      }}
      className="rounded-lg border bg-background p-3 space-y-2"
    >
      <div className="flex items-start gap-2">
        <button
          {...attributes}
          {...listeners}
          className="touch-none text-muted-foreground p-1"
          aria-label={`Move ${title(row, props)}`}
          disabled={!props.editable}
        >
          ⠿
        </button>
        <button className="font-medium text-base text-left" onClick={() => props.open(row)}>
          {title(row, props)}
        </button>
      </div>
      <Fields row={row} props={props} />
    </article>
  );
}
function BoardColumn({
  props,
  value,
  lane,
  rows,
  label,
  tone,
  count,
}: {
  props: ViewProps;
  value: CellValue;
  lane: CellValue;
  rows: DatabaseRow[];
  label: string;
  tone: BadgeTone;
  count: number;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const scroll = useRef<HTMLDivElement>(null);
  const drop = useDroppable({ id: `column:${JSON.stringify([value, lane])}`, data: { column: value, lane } });
  // Atlas does not enable React Compiler; Virtual maintains its own measurements.
  // eslint-disable-next-line react-hooks/incompatible-library
  const virtual = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroll.current,
    estimateSize: () => 150,
    overscan: 3,
  });
  return (
    <section
      ref={drop.setNodeRef}
      className={`db-board-column w-72 shrink-0 rounded-lg bg-muted/50 p-2 ${drop.isOver ? 'ring-2 ring-primary' : ''}`}
    >
      <button
        className="w-full text-left text-base font-medium px-2 py-2"
        aria-expanded={!collapsed}
        onClick={() => setCollapsed(!collapsed)}
      >
        <span className="flex items-center gap-2">
          <span aria-hidden className="text-muted-foreground">
            {collapsed ? '▸' : '▾'}
          </span>
          <Badge tone={tone} className="max-w-none whitespace-normal">
            {label}
          </Badge>
          <span className="text-muted-foreground tabular-nums">{count}</span>
        </span>
      </button>
      {!collapsed && (
        <div ref={scroll} className="h-[min(60dvh,600px)] overflow-y-auto">
          <SortableContext items={rows.map((r) => r._id)} strategy={verticalListSortingStrategy}>
            <div style={{ height: virtual.getTotalSize(), position: 'relative' }}>
              {virtual.getVirtualItems().map((v) => (
                <div
                  key={rows[v.index]._id}
                  data-index={v.index}
                  ref={virtual.measureElement}
                  className="absolute left-0 right-0 pb-2"
                  style={{ top: v.start }}
                >
                  <BoardCard row={rows[v.index]} props={props} column={value} lane={lane} />
                </div>
              ))}
            </div>
          </SortableContext>
        </div>
      )}
      {props.editable && props.add && (
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            const group = props.allProperties.find((p) => p.id === props.config.groupBy);
            const swimlane = props.allProperties.find((p) => p.id === props.config.settings?.swimlane);
            const preset = (p: Property, v: CellValue) =>
              p.type === 'person' ? (typeof v === 'string' ? [v] : []) : v;
            props.add!({
              ...(group ? { [group.id]: preset(group, value) } : {}),
              ...(swimlane ? { [swimlane.id]: preset(swimlane, lane) } : {}),
            });
          }}
        >
          + New
        </Button>
      )}
    </section>
  );
}
function Board(props: ViewProps) {
  const group = props.allProperties.find((p) => p.id === props.config.groupBy);
  const swimlane = props.allProperties.find((p) => p.id === props.config.settings?.swimlane);
  const [active, setActive] = useState<DatabaseRow>();
  const scroll = useRef<HTMLDivElement>(null);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 8 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const options = group?.type === 'person' ? props.members : (group?.settings?.options ?? []);
  const key = (v: CellValue | undefined) => (Array.isArray(v) ? (v[0] ?? null) : (v ?? null));
  // A row keeps the id of an option that was later removed. Its column still shows, so the row is never lost.
  const known = new Set<CellValue>(options.map((o) => o.id));
  const removed = [
    ...new Set<CellValue>([
      ...props.metadata.groups.map((g) => key(g.value)),
      ...props.rows.map((r) => key(r.values[group?.id ?? ''])),
    ]),
  ].filter((v) => v != null && !known.has(v));
  const columns: { value: CellValue; name: string; count: number }[] = [
    ...options.map((o) => ({ value: o.id, name: o.name, count: 0 })),
    ...removed.map((value) => ({ value, name: 'Unknown option', count: 0 })),
    {
      value: null,
      name: group?.type === 'person' ? 'Unassigned' : `No ${group?.name.toLowerCase() ?? 'value'}`,
      count: 0,
    },
  ];
  for (const c of columns)
    c.count = props.metadata.groups.filter((g) => key(g.value) === c.value).reduce((n, g) => n + g.count, 0);
  if (!(props.config.settings as { showEmptyGroups?: boolean } | undefined)?.showEmptyGroups) {
    const empty = columns.findIndex((column) => column.value === null && !column.count);
    if (empty >= 0) columns.splice(empty, 1);
  }
  const lanes: CellValue[] = swimlane
    ? [
        ...new Map(
          props.rows.map((r) => [JSON.stringify(key(r.values[swimlane.id])), key(r.values[swimlane.id])]),
        ).values(),
      ]
    : [null];
  const mobile = useIsMobile();
  // On a phone one column fills most of the width and the stage picker jumps between columns.
  const columnWidth = mobile ? Math.min(340, Math.round(window.innerWidth * 0.86)) : 300;
  const [stage, setStage] = useState(0);
  // Atlas does not enable React Compiler; Virtual maintains its own measurements.
  // eslint-disable-next-line react-hooks/incompatible-library
  const virtual = useVirtualizer({
    horizontal: true,
    count: columns.length,
    getScrollElement: () => scroll.current,
    estimateSize: () => columnWidth,
    overscan: 2,
  });
  if (!group || !['select', 'status', 'person'].includes(group.type))
    return (
      <p className="text-base text-muted-foreground p-6">
        Choose a select, status or person property in Group by to make board columns.
      </p>
    );
  const move = (event: DragEndEvent) => {
    setActive(undefined);
    const row = props.rows.find((r) => r._id === event.active.id);
    if (!row || !event.over || row._id === event.over.id) return;
    const data = event.over.data.current as { column: CellValue; lane: CellValue } | undefined;
    if (!data) return;
    const peers = props.rows.filter(
      (r) => key(r.values[group.id]) === data.column && (!swimlane || key(r.values[swimlane.id]) === data.lane),
    );
    const moved = boardMove(
      row,
      props.rows.find((r) => r._id === event.over!.id),
      peers,
      group,
      data.column,
      swimlane ? { property: swimlane, value: data.lane } : undefined,
    );
    props.edit(row, moved.values, props.config.sorts?.length ? undefined : moved.order);
  };
  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCorners}
      onDragStart={(e) => setActive(props.rows.find((r) => r._id === e.active.id))}
      onDragCancel={() => setActive(undefined)}
      onDragEnd={move}
    >
      {props.metadata.groupsTruncated && (
        <p className="px-1 pb-2 text-xs text-muted-foreground">
          +{(props.metadata.groupsTotal - props.metadata.groups.length).toLocaleString('en-IN')} more groups
        </p>
      )}
      {mobile && columns.length > 1 && (
        <div role="tablist" aria-label="Stage" className="db-stage-tabs">
          {columns.map((c, i) => {
            const count = props.metadata.groups.filter((g) => key(g.value) === c.value).reduce((n, g) => n + g.count, 0);
            return (
              <button
                key={`${i}`}
                type="button"
                role="tab"
                aria-selected={stage === i}
                onClick={() => {
                  setStage(i);
                  glideTo(scroll.current, { left: i * columnWidth });
                }}
              >
                <span className="truncate">
                  {c.name === 'Unknown option' ? 'Unknown option' : presentValue(c.value, group) || c.name}
                </span>
                <span className="tabular-nums text-muted-foreground">{count}</span>
              </button>
            );
          })}
        </div>
      )}
      <div
        ref={scroll}
        className={`overflow-x-auto ${mobile ? 'db-board-swipe' : ''}`}
        onScroll={(e) => {
          if (mobile) setStage(Math.min(columns.length - 1, Math.round(e.currentTarget.scrollLeft / columnWidth)));
        }}
      >
        {lanes.map((lane) => (
          <div key={JSON.stringify(lane)} className="mb-5">
            {swimlane && <h3 className="text-base font-medium mb-2">{presentValue(lane, swimlane) || 'Empty'}</h3>}
            <div style={{ width: virtual.getTotalSize(), height: 'min(66dvh,660px)', position: 'relative' }}>
              {virtual.getVirtualItems().map((v) => {
                const c = columns[v.index];
                const rows = props.rows.filter(
                  (r) => key(r.values[group.id]) === c.value && (!swimlane || key(r.values[swimlane.id]) === lane),
                );
                return (
                  <div
                    key={JSON.stringify(c.value)}
                    className="db-board-column-wrap"
                    style={{ position: 'absolute', left: v.start, width: columnWidth - 16 }}
                  >
                    <BoardColumn
                      props={props}
                      rows={rows}
                      value={c.value}
                      lane={lane}
                      label={c.name}
                      tone={
                        group.type === 'person' || c.name === 'Removed option' || c.value == null
                          ? 'neutral'
                          : optionTone(group?.settings?.options?.find((o) => o.id === c.value)?.color)
                      }
                      count={swimlane ? rows.length : c.count}
                    />
                  </div>
                );
              })}
            </div>
          </div>
        ))}
      </div>
      <DragOverlay>
        {active && (
          <div className="rounded-lg border bg-background p-4 shadow-float text-base w-64">{title(active, props)}</div>
        )}
      </DragOverlay>
    </DndContext>
  );
}
function CalendarCard({ row, props, day }: { row: DatabaseRow; props: ViewProps; day: string }) {
  const { setNodeRef, transform, isDragging, attributes, listeners } = useDraggable({
    id: `${row._id}:${day}`,
    data: { rowId: row._id },
    disabled: !props.editable,
  });
  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), opacity: isDragging ? 0.4 : 1 }}
      className="flex rounded border bg-background text-xs p-1 gap-1"
    >
      <button
        {...attributes}
        {...listeners}
        className="touch-none"
        disabled={!props.editable}
        aria-label={`Reschedule ${title(row, props)}`}
      >
        ⠿
      </button>
      <button className="text-left truncate flex-1" title={title(row, props)} onClick={() => props.open(row)}>
        {title(row, props)}
      </button>
    </div>
  );
}
const DAY_CARDS = 3;
function CalendarDay({ day, props, rows }: { day: string; props: ViewProps; rows: DatabaseRow[] }) {
  const { setNodeRef, isOver } = useDroppable({ id: day });
  const [expanded, setExpanded] = useState(false);
  const shown = expanded ? rows : rows.slice(0, DAY_CARDS);
  return (
    <div
      ref={setNodeRef}
      data-has-rows={rows.length > 0}
      className={`db-calendar-day min-h-28 min-w-0 border p-2 space-y-1 ${isOver ? 'bg-primary/10' : ''}`}
    >
      <div className="text-xs text-muted-foreground mb-2">
        {new Date(`${day}T00:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' })}
      </div>
      {props.editable && props.add && (
        <button
          className="text-xs text-muted-foreground"
          aria-label={`New row on ${day}`}
          onClick={() => {
            const property =
              props.allProperties.find((p) => p.id === props.config.settings?.dateProperty) ??
              props.allProperties.find((p) => p.type === 'date');
            if (property) props.add!({ [property.id]: { start: day } });
          }}
        >
          + New
        </button>
      )}
      {shown.map((r) => (
        <CalendarCard key={r._id} row={r} props={props} day={day} />
      ))}
      {rows.length > DAY_CARDS && (
        <button
          type="button"
          className="text-xs text-muted-foreground underline-offset-2 hover:underline"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? 'Show less' : `+${rows.length - DAY_CARDS} more`}
        </button>
      )}
    </div>
  );
}

/** Counts of the loaded rows by status, so the calendar says what each colour means. */
function CalendarLegend({ props }: { props: ViewProps }) {
  const status = props.allProperties.find((p) => p.type === 'status') ?? props.allProperties.find((p) => p.type === 'select');
  if (!status) return null;
  const options = status.settings?.options ?? [];
  const counts = new Map<string, number>();
  for (const row of props.rows) {
    const value = row.values[status.id];
    if (typeof value === 'string') counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return (
    <ul className="db-calendar-legend" aria-label="Status legend">
      {options.map((option) => (
        <li key={option.id}>
          <Badge tone={optionTone(option.color)}>{option.name}</Badge>
          <span className="tabular-nums text-muted-foreground">{counts.get(option.id) ?? 0}</span>
        </li>
      ))}
    </ul>
  );
}
function Calendar(props: ViewProps) {
  const property =
    props.allProperties.find((p) => p.id === props.config.settings?.dateProperty) ??
    props.allProperties.find((p) => p.type === 'date');
  const trayRequest: ViewRequest = useMemo(
    () => ({
      ...props.request,
      dateRange: undefined,
      filters: {
        op: 'and',
        filters: [
          ...(props.request.filters ? [props.request.filters] : []),
          property ? { propertyId: property.id, op: 'empty' } : { op: 'or', filters: [] },
        ],
      },
    }),
    [props.request, property],
  );
  const tray = useRows(props.databaseId, trayRequest);
  const undated = { rows: tray.rows, total: tray.metadata?.total ?? 0, cursor: tray.hasMore };
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 8 } }));
  const mode = props.config.settings?.calendarMode ?? 'month';
  const days = calendarDays(props.anchor, mode);
  const [active, setActive] = useState<DatabaseRow>();
  if (!property)
    return <p className="text-base text-muted-foreground p-6">Add a date property to place rows on a calendar.</p>;
  const move = (amount: number) => {
    const date = new Date(`${props.anchor}T00:00:00Z`);
    if (mode === 'month') {
      date.setUTCDate(1);
      date.setUTCMonth(date.getUTCMonth() + amount);
    } else date.setUTCDate(date.getUTCDate() + amount * 7);
    props.setAnchor(date.toISOString().slice(0, 10));
  };
  const all = [...props.rows, ...(undated?.rows ?? [])];
  return (
    <>
      <div className="flex flex-wrap items-center gap-2 mb-3">
        <div role="group" aria-label="Calendar mode" className="db-segmented">
          {(['month', 'week'] as const).map((value) => (
            <button
              key={value}
              type="button"
              aria-pressed={mode === value}
              onClick={() =>
                props.change({ ...props.config, settings: { ...props.config.settings, calendarMode: value } })
              }
            >
              {value === 'month' ? 'Month' : 'Week'}
            </button>
          ))}
        </div>
        <Button size="sm" variant="outline" onClick={() => move(-1)}>
          Previous
        </Button>
        <span className="text-base font-medium">
          {new Date(`${props.anchor}T00:00:00Z`).toLocaleDateString('en-IN', {
            month: 'long',
            year: 'numeric',
            timeZone: 'UTC',
          })}
        </span>
        <Button size="sm" variant="outline" onClick={() => move(1)}>
          Next
        </Button>
        <Button size="sm" variant="ghost" onClick={() => props.setAnchor(new Date().toISOString().slice(0, 10))}>
          Today
        </Button>
        <CalendarLegend props={props} />
      </div>
      <DndContext
        sensors={sensors}
        onDragStart={(e) => setActive(all.find((r) => r._id === e.active.data.current?.rowId))}
        onDragCancel={() => setActive(undefined)}
        onDragEnd={(e) => {
          setActive(undefined);
          const row = all.find((r) => r._id === e.active.data.current?.rowId);
          if (row && e.over && /^\d{4}-\d{2}-\d{2}$/.test(String(e.over.id)))
            props.edit(row, { [property.id]: reschedule(row.values[property.id], String(e.over.id)) });
        }}
      >
        <div className="flex flex-col lg:flex-row gap-3">
          <div className="db-calendar-scroll min-w-0 flex-1 overflow-x-auto" tabIndex={0} aria-label="Calendar dates">
            <div className="db-calendar-grid grid grid-cols-7 min-w-[700px]">
              {['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((d) => (
                <div key={d} className="text-xs text-muted-foreground p-2">
                  {d}
                </div>
              ))}
              {days.map((day) => (
                <CalendarDay
                  key={day}
                  day={day}
                  props={props}
                  rows={props.rows.filter((r) => onDay(r.values[property.id], day))}
                />
              ))}
            </div>
          </div>
          <aside className="w-full lg:w-60 shrink-0 border rounded-lg p-3 space-y-2">
            <h3 className="text-base font-medium">Undated · {undated?.total ?? 0}</h3>
            {undated?.rows
              .filter((row) => !props.hiddenGroups?.has(groupId(row.values[props.config.groupBy ?? ''])))
              .map((row) => (
                <CalendarCard key={row._id} row={row} props={props} day="undated" />
              ))}
            {tray.offset > 0 && (
              <Button size="sm" variant="ghost" onClick={tray.loadPrevious}>
                Earlier undated rows
              </Button>
            )}
            {tray.hasMore && (
              <Button size="sm" variant="ghost" disabled={tray.loading} onClick={tray.loadMore}>
                More undated rows
              </Button>
            )}
          </aside>
        </div>
        <DragOverlay>
          {active && <div className="rounded border p-3 bg-background shadow-float text-base">{title(active, props)}</div>}
        </DragOverlay>
      </DndContext>
    </>
  );
}
export function OtherViews(props: ViewProps) {
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const group = props.allProperties.find((p) => p.id === props.config.groupBy);
  return (
    <div className="db-controls">
      {props.type === 'calendar' && group && (
        <div className="flex flex-wrap gap-2 mb-3">
          {props.metadata.groups.map((g) => {
            const key = groupId(g.value);
            return (
              <button
                key={key}
                className="text-xs border rounded px-2 py-1"
                aria-expanded={!collapsed.has(key)}
                onClick={() =>
                  setCollapsed((old) => {
                    const next = new Set(old);
                    if (next.has(key)) next.delete(key);
                    else next.add(key);
                    return next;
                  })
                }
              >
                {collapsed.has(key) ? '▸' : '▾'} {groupLabel(g.value, group) || 'Empty'} · {g.count}
              </button>
            );
          })}
          {props.metadata.groupsTruncated && (
          <span className="text-xs text-muted-foreground">
            +{(props.metadata.groupsTotal - props.metadata.groups.length).toLocaleString('en-IN')} more groups
          </span>
        )}
        </div>
      )}
      {props.type === 'board' ? (
        <Board {...props} />
      ) : props.type === 'timeline' ? (
        <Timeline {...props} />
      ) : props.type === 'calendar' ? (
        <Calendar
          {...props}
          hiddenGroups={collapsed}
          rows={props.rows.filter((r) => !collapsed.has(groupId(r.values[group?.id ?? ''])))}
        />
      ) : (
        <VirtualCards {...props} />
      )}
      <p className="text-xs text-muted-foreground mt-3">
        {plural(props.metadata.total, 'row')}
        {Object.entries(props.metadata.aggregates).map(
          ([id, value]) =>
            ` · ${props.allProperties.find((p) => p.id === id)?.name}: ${value?.toLocaleString('en-IN') ?? '—'}`,
        )}
      </p>
    </div>
  );
}
