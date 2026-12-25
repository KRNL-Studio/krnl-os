import { useServerReason } from '@/components/serverAction';
import { calendarDay, monthYear } from '@/lib/dates';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useQuery } from 'convex/react';
import {
  DndContext,
  PointerSensor,
  KeyboardSensor,
  useSensor,
  useSensors,
  useDroppable,
  useDraggable,
  useDndContext,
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
import { api } from '../../shared/api';
import type { Id } from '../../shared/api';
import { Timeline } from './Timeline';
import { NoDateProperty } from './NoDateProperty';
import { Cell } from './Cell';
import { nestedRows } from '../../shared/databaseHierarchy';
import { SubitemToggle, useRowMenuItems } from './Subitems';
import { useRows } from './useRows';
import { ChevronDown, ChevronLeft, ChevronRight, GripVertical, Plus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { List, ListRow } from '@/components/ui/list-row';
import { Avatar } from '@/shell/Avatar';
import { GroupChips } from './TableGrid';
import { Badge, type BadgeTone } from '@/components/ui/badge';
import { useIsMobile } from '@/hooks/use-mobile';
import { optionTone } from './optionTone';
import { presentValue, type CellMember } from './presentation';
import { boardMove, calendarDays, onDay, reschedule } from '../../shared/databaseViews';
import {
  displayValue,
  groupId,
  type CellValue,
  type DatabaseRow,
  type Property,
  type Values,
  type ViewConfig,
  type ViewRequest,
  type ViewResult,
  type ViewType,
  localDay,
} from '../../shared/databases';
import { glideTo } from '@/lib/motion';
import { pictureAt } from '@/lib/pictures';
import { plural } from '@/lib/selection';
import { cn } from '@/lib/utils';
import { Hint } from '@/components/Hint';
import { isImage } from '@/attachments/files';
import { SegmentedControl } from '@/components/ui/segmented';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { BOARD_GROUPS, NoGroupProperty } from './NoGroupProperty';
import { listFieldCount, narrowFields } from './listFields';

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
  members: CellMember[];
  editable: boolean;
  request: ViewRequest;
  databaseId: Id<'databases'>;
  anchor: string;
  setAnchor: (day: string) => void;
  change: (config: ViewConfig) => void;
  edit: (row: DatabaseRow, values: Values, order?: number) => void;
  open: (row: DatabaseRow) => void;
  /** Opens the new property dialog, for a calendar or timeline with no date property. Absent when it cannot be. */
  addProperty?: () => void;
  /** False where the view's settings cannot change, such as a linked view in a document that cannot be edited. */
  configurable?: boolean;
};
/** Whether every row the view asked for is here, so counting them gives a true number. */
const allLoaded = (props: ViewProps) => !props.hasMore && !props.loading && !props.offset;

/** A card's properties: names in one column, values in the next. A name sits on its value's first line. */
function Fields({ row, props, only }: { row: DatabaseRow; props: ViewProps; only?: Property[] }) {
  return (
    <div className="db-fields grid grid-cols-[5.5rem_minmax(0,1fr)] items-start gap-x-3 gap-y-1 text-xs">
      {(only ?? props.properties)
        .filter((p) => p.type !== 'title')
        .map((p) => (
          <div key={p.id} className="contents">
            <span className="db-field-label truncate text-muted-foreground" title={p.name}>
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
function Cover({ row, property, width }: { row: DatabaseRow; property?: Property; width: number }) {
  const page = useQuery(api.docs.get, row.pageId ? { docId: row.pageId as Id<'docs'> } : 'skip');
  const first = page?.doc.cover;
  const values = property ? row.values[property.id] : undefined;
  const id = Array.isArray(values) ? values[0] : first?.match(/^atlas:\/\/file\/([a-zA-Z0-9_-]+)$/)?.[1];
  const attachment = useQuery(api.filesAccess.read, id ? { storageId: id as Id<'_storage'> } : 'skip');
  // Show pictures, including SVGs, in an <img>. Other files are for download.
  const src =
    attachment && isImage(attachment.contentType)
      ? pictureAt(attachment.url, width)
      : first && /^https?:\/\//.test(first)
        ? first
        : undefined;
  // A gallery with covers keeps its titles aligned while links resolve, even on cards without a picture.
  return (
    <div className="h-36 w-full shrink-0 bg-muted">
      {src && <img src={src} alt="" loading="lazy" className="size-full object-cover" />}
    </div>
  );
}
/** A gallery card: cover, the title, four key properties and the owner. */
function GalleryCard({ row, props, width }: { row: DatabaseRow; props: ViewProps; width: number }) {
  const owner = props.allProperties.find((p) => p.type === 'person');
  const cover = props.allProperties.find((p) => p.id === props.config.settings?.coverProperty);
  const keyProperties = props.properties.filter((p) => p.type !== 'title' && p !== owner).slice(0, 4);
  const ownerValue = owner ? row.values[owner.id] : undefined;
  const ownerId = Array.isArray(ownerValue) ? ownerValue[0] : ownerValue;
  const member = typeof ownerId === 'string' ? props.members.find((m) => m.id === ownerId) : undefined;
  const ownerName = typeof ownerId === 'string' ? (member?.name ?? 'Member') : '';
  return (
    <Card render={<article />} className="flex min-w-0 flex-col overflow-hidden">
      {cover && <Cover row={row} property={cover} width={width} />}
      <div className="flex-1 space-y-3 p-3">
        <Button variant="ghost" className="db-card-name" onClick={() => props.open(row)}>
          {title(row, props)}
        </Button>
        <Fields row={row} props={props} only={keyProperties} />
      </div>
      {owner && (
        <footer className="flex items-center gap-2 px-3 pb-3 text-xs text-muted-foreground">
          {ownerName ? (
            <Avatar name={ownerName} url={member?.url} agent={member?.agent} size="sm" />
          ) : (
            <span aria-hidden className="size-5 rounded-full border border-dashed border-input" />
          )}
          <span className="truncate">{ownerName || 'No owner'}</span>
        </footer>
      )}
    </Card>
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
  // In steps, so a window being resized does not ask for its covers again at every width.
  const coverWidth = Math.ceil(width / columns / 100) * 100;
  // A narrow list puts a row's properties on a second line under its name, each name before its value.
  const narrow = width < 640;
  // The sub-item toggle's cell only where a row has sub-items or is one, so a flat list starts at the name.
  const nested = props.type === 'list' && props.rows.some((r) => r.hasChildren || r.ancestors?.length);
  const fields = props.properties.filter((p) => p.type !== 'title');
  /* A wide list lays its properties on fixed 112 px columns under a row of labels, as many as fit in 65% of the
     width (spec 3.1); the Display menu chooses which come first. A narrow list puts them all on the second line. */
  const listFields = narrow ? fields : fields.slice(0, listFieldCount(width));
  const menuOf = useRowMenuItems(props.databaseId);
  // The column labels stick to the top of the list, and the virtual rows start below them.
  const showHead = !gallery && !narrow && rows.length > 0;
  const head = useRef<HTMLDivElement>(null);
  const [measuredHead, setMeasuredHead] = useState(0);
  useEffect(() => {
    const element = head.current;
    if (!element) return;
    const watch = new ResizeObserver(() => setMeasuredHead(element.offsetHeight));
    watch.observe(element);
    return () => watch.disconnect();
  }, [showHead]);
  const headHeight = showHead ? measuredHead : 0;
  // Atlas does not enable React Compiler; Virtual maintains its own measurements.
  // eslint-disable-next-line react-hooks/incompatible-library
  const virtual = useVirtualizer({
    count: Math.ceil(rows.length / columns),
    getScrollElement: () => scroll.current,
    estimateSize: () => (gallery ? 130 + props.properties.length * 28 : narrow ? 60 : 36),
    overscan: 5,
    scrollMargin: headHeight,
    scrollPaddingStart: headHeight,
  });
  /* A virtual List leaves the arrow keys to its owner, since only some rows are mounted: scroll the next row into
     the window, then move the list's one tab stop to it. */
  const moveFocus = (e: KeyboardEvent<HTMLDivElement>) => {
    const row = e.target instanceof HTMLElement && e.target.matches('[data-slot=list-row]') ? e.target : null;
    if (gallery || !row || e.defaultPrevented || e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return;
    const at = Number(row.dataset.index);
    const last = rows.length - 1;
    const next =
      e.key === 'ArrowDown' || e.key === 'j'
        ? Math.min(at + 1, last)
        : e.key === 'ArrowUp' || e.key === 'k'
          ? Math.max(at - 1, 0)
          : e.key === 'Home'
            ? 0
            : e.key === 'End'
              ? last
              : null;
    if (next === null || Number.isNaN(at)) return;
    e.preventDefault();
    if (next === at) return;
    virtual.scrollToIndex(next);
    const list = row.closest('[data-slot=list]');
    let tries = 0;
    const land = () => {
      const target = list?.querySelector<HTMLElement>(`[data-slot=list-row][data-index="${next}"]`);
      if (!target) {
        if (++tries < 10) requestAnimationFrame(land);
        return;
      }
      row.tabIndex = -1;
      target.tabIndex = 0;
      target.focus();
    };
    land();
  };
  // Cards remain bounded by the live page cache; list rows are virtualized individually.
  return (
    <>
      {group && (
        <div className="mb-2">
          <GroupChips metadata={props.metadata} group={group} collapsed={collapsed} setCollapsed={setCollapsed} />
        </div>
      )}
      <div ref={scroll} className="db-card-scroll @container p-px" onKeyDown={moveFocus}>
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
                  <GalleryCard key={row._id} row={row} props={props} width={coverWidth} />
                ))}
              </div>
            ))}
          </div>
        ) : (
          <>
            {showHead && (
              // The column labels: a row of the same shape, inert and hidden from screen readers, which hear each
              // value's name with it. Both lists keep the "⋯" slot, so the labels sit over their values.
              <div ref={head} inert aria-hidden className="db-list-head">
                <List aria-label="Columns" layout="flush" density="compact" reserve={{ menu: true }}>
                  <ListRow
                    disabled
                    lead={nested ? [<span key="toggle" className="inline-flex size-6 shrink-0" />] : undefined}
                    title={
                      <span className="text-xs">
                        {props.allProperties.find((p) => p.type === 'title')?.name ?? 'Name'}
                      </span>
                    }
                    trailing={[
                      <div key="labels" className="db-list-properties flex items-center gap-4 overflow-hidden">
                        {listFields.map((p) => (
                          <span key={p.id} className="w-28 flex-none truncate text-left">
                            {p.name}
                          </span>
                        ))}
                      </div>,
                    ]}
                  />
                </List>
              </div>
            )}
            <List
              aria-label="Rows"
              virtual
              layout="flush"
              reserve={{ menu: !narrow }}
              density={narrow ? 'two-line' : 'default'}
              style={{ height: virtual.getTotalSize(), position: 'relative' }}
            >
              {virtual.getVirtualItems().map((v) => {
                const row = rows[v.index];
                const properties = (
                  <div
                    className={cn(
                      'db-list-properties flex items-center gap-4 overflow-hidden',
                      narrow && 'db-list-narrow',
                    )}
                  >
                    {(narrow ? narrowFields(row, listFields) : listFields).map((p) => (
                      <div className={cn('db-fields text-xs', narrow ? 'max-w-48' : 'w-28 flex-none')} key={p.id}>
                        <span className={narrow ? 'shrink-0 text-subtle-foreground' : 'sr-only'}>{p.name}</span>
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
                return (
                  <ListRow
                    key={row._id}
                    ref={(el) => {
                      if (!el) return;
                      el.dataset.index = String(v.index);
                      virtual.measureElement(el);
                    }}
                    style={{
                      position: 'absolute',
                      top: v.start - headHeight,
                      right: 0,
                      left: 0,
                      opacity: row.contextOnly ? 0.5 : 1,
                    }}
                    lead={
                      nested
                        ? [
                            <SubitemToggle
                              key="toggle"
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
                            />,
                          ]
                        : undefined
                    }
                    title={title(row, props)}
                    onOpen={() => props.open(row)}
                    secondary={narrow ? properties : undefined}
                    trailing={narrow ? undefined : [properties]}
                    menu={props.editable ? menuOf(row) : undefined}
                    menuLabel="Row actions"
                  />
                );
              })}
            </List>
          </>
        )}
      </div>
      {props.editable && props.add && (
        <div className="db-new-row">
          <Button requiresServer size="sm" variant="ghost" onClick={() => props.add!({})}>
            <Plus />
            New row
          </Button>
        </div>
      )}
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
    >
      <Card className="space-y-2 p-3">
        <div className="flex items-start gap-1">
          <Button
            variant="ghost"
            size="icon-xs"
            {...attributes}
            {...listeners}
            className="db-drag-handle -ml-1 touch-none text-faint-foreground"
            aria-label={`Move ${title(row, props)}`}
            disabled={!props.editable}
          >
            <GripVertical className="size-3.5" aria-hidden />
          </Button>
          <Button variant="ghost" className="db-card-name" onClick={() => props.open(row)}>
            {title(row, props)}
          </Button>
        </div>
        <Fields row={row} props={props} />
      </Card>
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
  /** Absent while it is not known: a cell of a swimlane counts its own rows, and some are not loaded. */
  count?: number;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const scroll = useRef<HTMLDivElement>(null);
  const drop = useDroppable({ id: `column:${JSON.stringify([value, lane])}`, data: { column: value, lane } });
  // The ring marks the column a card will land in, whether the pointer is over the column or over a card in it.
  const target = useDndContext().over?.data.current as { column: CellValue; lane: CellValue } | undefined;
  const landing =
    drop.isOver || (!!target && JSON.stringify([target.column, target.lane]) === JSON.stringify([value, lane]));
  // Atlas does not enable React Compiler; Virtual maintains its own measurements.
  // eslint-disable-next-line react-hooks/incompatible-library
  const virtual = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroll.current,
    estimateSize: () => 150,
    overscan: 3,
  });
  return (
    <section ref={drop.setNodeRef} className="db-board-column" data-landing={landing || undefined}>
      <Button
        variant="ghost"
        size="sm"
        className="w-full justify-start px-1.5 aria-expanded:bg-transparent"
        aria-expanded={!collapsed}
        onClick={() => setCollapsed(!collapsed)}
      >
        <span className="flex items-center gap-2">
          {collapsed ? (
            <ChevronRight aria-hidden className="text-faint-foreground" />
          ) : (
            <ChevronDown aria-hidden className="text-faint-foreground" />
          )}
          <Badge tone={tone} className="max-w-none whitespace-normal">
            {label}
          </Badge>
          <span className="font-normal text-subtle-foreground tabular-nums">{count}</span>
        </span>
      </Button>
      {!collapsed && (
        <div ref={scroll} className="db-board-scroll">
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
          requiresServer
          size="sm"
          variant="ghost"
          className="w-full justify-start"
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
          <Plus />
          New row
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
  if (!group || !(BOARD_GROUPS as readonly string[]).includes(group.type))
    return (
      <NoGroupProperty
        properties={props.allProperties}
        config={props.config}
        editable={props.editable}
        configurable={props.configurable !== false}
        change={props.change}
        addProperty={props.addProperty}
      />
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
        <Tabs
          value={String(stage)}
          onValueChange={(next) => {
            const i = Number(next);
            setStage(i);
            glideTo(scroll.current, { left: i * columnWidth });
          }}
        >
          <TabsList variant="line" aria-label="Stage" className="db-stage-tabs">
            {columns.map((c, i) => {
              const count = props.metadata.groups
                .filter((g) => key(g.value) === c.value)
                .reduce((n, g) => n + g.count, 0);
              return (
                <TabsTrigger key={`${i}`} value={String(i)} className="flex-none">
                  <span className="max-w-36 truncate">
                    {c.name === 'Unknown option' ? 'Unknown option' : presentValue(c.value, group) || c.name}
                  </span>
                  <span className="text-subtle-foreground tabular-nums">{count}</span>
                </TabsTrigger>
              );
            })}
          </TabsList>
        </Tabs>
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
            {swimlane && <h3 className="mb-2 text-sm font-medium">{presentValue(lane, swimlane) || 'Empty'}</h3>}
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
                      count={swimlane ? (allLoaded(props) ? rows.length : undefined) : c.count}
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
          <div className="w-64 rounded-lg bg-popover p-3 text-sm font-medium text-popover-foreground shadow-float">
            {title(active, props)}
          </div>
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
      className="db-calendar-card"
    >
      <Button
        variant="ghost"
        size="icon-xs"
        {...attributes}
        {...listeners}
        className="db-drag-handle touch-none text-faint-foreground"
        disabled={!props.editable}
        aria-label={`Reschedule ${title(row, props)}`}
      >
        <GripVertical className="size-3" aria-hidden />
      </Button>
      <Button variant="ghost" size="xs" className="db-calendar-name" onClick={() => props.open(row)}>
        <span className="truncate">{title(row, props)}</span>
      </Button>
    </div>
  );
}
const DAY_CARDS = 3;
function CalendarDay({ day, props, rows }: { day: string; props: ViewProps; rows: DatabaseRow[] }) {
  const reason = useServerReason();
  const { setNodeRef, isOver } = useDroppable({ id: day });
  const [expanded, setExpanded] = useState(false);
  const shown = expanded ? rows : rows.slice(0, DAY_CARDS);
  return (
    <div
      ref={setNodeRef}
      data-has-rows={rows.length > 0}
      className={`db-calendar-day min-h-28 min-w-0 space-y-1 p-1.5 ${isOver ? 'bg-fill-hover' : ''}`}
    >
      <div className="flex min-h-6 items-center justify-between gap-1 pl-0.5 text-xs text-muted-foreground">
        {calendarDay(day, 'tick')}
        {props.editable && props.add && (
          // On touch the toolbar's New row button already gives the reason for the whole calendar.
          <Hint label={reason ?? 'New row'}>
            <Button
              disabled={!!reason}
              aria-description={reason}
              variant="ghost"
              size="icon-xs"
              className="db-calendar-new"
              aria-label={`New row on ${calendarDay(day)}`}
              onClick={() => {
                const property =
                  props.allProperties.find((p) => p.id === props.config.settings?.dateProperty) ??
                  props.allProperties.find((p) => p.type === 'date');
                if (property) props.add!({ [property.id]: { start: day } });
              }}
            >
              <Plus aria-hidden />
            </Button>
          </Hint>
        )}
      </div>
      {shown.map((r) => (
        <CalendarCard key={r._id} row={r} props={props} day={day} />
      ))}
      {rows.length > DAY_CARDS && (
        <Button variant="ghost" size="xs" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? 'Show less' : `+${rows.length - DAY_CARDS} more`}
        </Button>
      )}
    </div>
  );
}

/** What each colour on the calendar means, and how many rows have it once all of them are here. */
function CalendarLegend({ props }: { props: ViewProps }) {
  const status =
    props.allProperties.find((p) => p.type === 'status') ?? props.allProperties.find((p) => p.type === 'select');
  if (!status) return null;
  const options = status.settings?.options ?? [];
  const whole = allLoaded(props);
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
          {whole && <span className="tabular-nums text-muted-foreground">{counts.get(option.id) ?? 0}</span>}
        </li>
      ))}
    </ul>
  );
}
function Calendar({ loaded, ...props }: ViewProps & { loaded: number }) {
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
  if (!property) return <NoDateProperty view="calendar" onAdd={props.addProperty} />;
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
        <SegmentedControl
          aria-label="Calendar mode"
          value={mode}
          items={[
            { value: 'month', label: 'Month' },
            { value: 'week', label: 'Week' },
          ]}
          onValueChange={(value) =>
            props.change({ ...props.config, settings: { ...props.config.settings, calendarMode: value } })
          }
        />
        {/* Today and the arrows, as on the timeline, so the bar fits one line on a phone. */}
        <Button size="sm" variant="secondary" onClick={() => props.setAnchor(localDay())}>
          Today
        </Button>
        <Hint label="Previous">
          <Button size="icon-sm" variant="ghost" aria-label="Previous" onClick={() => move(-1)}>
            <ChevronLeft />
          </Button>
        </Hint>
        <Hint label="Next">
          <Button size="icon-sm" variant="ghost" aria-label="Next" onClick={() => move(1)}>
            <ChevronRight />
          </Button>
        </Hint>
        <span className="text-sm font-medium">
          {monthYear(new Date(`${props.anchor}T00:00:00`))}
        </span>
        {/* Up here, as the grid is taller than the screen: a day must not look free when its rows are only not loaded. */}
        {!allLoaded(props) && (
          <span className="flex items-center gap-1 text-xs text-muted-foreground tabular-nums">
            Showing {loaded.toLocaleString('en-IN')} of {plural(props.metadata.total, 'row')}
            {(props.hasMore || props.loading) && (
              <Button size="sm" variant="ghost" disabled={props.loading} onClick={props.loadMore}>
                Load more
              </Button>
            )}
          </span>
        )}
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
            <div className="db-calendar-grid grid grid-cols-7 min-w-175">
              {['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((d) => (
                <div key={d} className="db-calendar-weekday">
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
          <aside className="w-full shrink-0 space-y-1 lg:w-60">
            <h3 className="flex h-8 items-center gap-2 text-sm font-medium">
              Undated <span className="font-normal text-subtle-foreground tabular-nums">{undated?.total ?? 0}</span>
            </h3>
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
          {active && (
            <div className="rounded-md bg-popover px-2 py-1.5 text-xs font-medium text-popover-foreground shadow-float">
              {title(active, props)}
            </div>
          )}
        </DragOverlay>
      </DndContext>
    </>
  );
}
export function OtherViews(props: ViewProps) {
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const group = props.allProperties.find((p) => p.id === props.config.groupBy);
  return (
    <div className="db-controls db-view-rows">
      {props.type === 'calendar' && group && (
        <div className="mb-3">
          <GroupChips metadata={props.metadata} group={group} collapsed={collapsed} setCollapsed={setCollapsed} />
        </div>
      )}
      {props.type === 'board' ? (
        <Board {...props} />
      ) : props.type === 'timeline' ? (
        <Timeline {...props} />
      ) : props.type === 'calendar' ? (
        <Calendar
          {...props}
          loaded={props.rows.length}
          hiddenGroups={collapsed}
          rows={props.rows.filter((r) => !collapsed.has(groupId(r.values[group?.id ?? ''])))}
        />
      ) : (
        <VirtualCards {...props} />
      )}
      {/* The count alone says nothing the rows do not (spec 6.1); it shows with the totals a view asks for. */}
      {Object.keys(props.metadata.aggregates).length > 0 && (
        <p className="mt-3 text-xs text-subtle-foreground tabular-nums">
          {plural(props.metadata.total, 'row')}
          {Object.entries(props.metadata.aggregates).map(
            ([id, value]) =>
              ` · ${props.allProperties.find((p) => p.id === id)?.name}: ${value?.toLocaleString('en-IN') ?? '—'}`,
          )}
        </p>
      )}
    </div>
  );
}
