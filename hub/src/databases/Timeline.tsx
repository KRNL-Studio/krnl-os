import { ArrowUpRight, ChevronDown, ChevronLeft, ChevronRight } from 'lucide-react';
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent,
  type KeyboardEvent,
} from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { ViewProps } from './Views';
import { Button } from '@/components/ui/button';
import { Skeleton, barWidth } from '@/components/ui/skeleton';
import { Cell } from './Cell';
import { useRows } from './useRows';
import { presentValue } from './presentation';
import { dayNumber, shiftDay, timelineDates, timelineEdit, timelineWindow } from '../../shared/databaseTimeline';
import { displayValue, localDay, type DatabaseRow, type ViewRequest } from '../../shared/databases';
import { glideTo } from '@/lib/motion';
import { Hint } from '@/components/Hint';
import { NoDateProperty } from './NoDateProperty';
import { barEdge, shownBarControl, ticksInView } from './timelineEdges';

const ReadOnlyCell = memo(function ReadOnlyCell({
  row,
  property,
  value,
  members,
  open,
}: {
  row: DatabaseRow;
  property: ViewProps['properties'][number];
  value: DatabaseRow['values'][string];
  members: ViewProps['members'];
  open: ViewProps['open'];
}) {
  return (
    <Cell
      property={property}
      value={value}
      relations={row.relations?.[property.id]}
      error={row.computedErrors?.[property.id]}
      editable={false}
      members={members}
      commit={() => {}}
      open={() => open(row)}
    />
  );
});

const PropertyPane = memo(function PropertyPane({
  paneKey,
  width,
  count,
  columns,
  row,
  values,
  members,
  open,
  register,
  scrolled,
}: {
  paneKey: string;
  width: number;
  count: number;
  columns: { property: ViewProps['properties'][number]; index: number }[];
  row?: DatabaseRow;
  values?: DatabaseRow['values'];
  members: ViewProps['members'];
  open: ViewProps['open'];
  register: (key: string, element: HTMLDivElement | null) => void;
  scrolled: (left: number) => void;
}) {
  const ref = useCallback((element: HTMLDivElement | null) => register(paneKey, element), [register, paneKey]);
  return (
    <div
      className="db-timeline-table"
      style={{ width }}
      ref={ref}
      onScroll={(event) => scrolled(event.currentTarget.scrollLeft)}
      tabIndex={row ? undefined : 0}
      role={row ? undefined : 'region'}
      aria-label={row ? undefined : 'Timeline properties. Scroll horizontally to see selected properties'}
    >
      <div style={{ width: count * 160, height: '100%', position: 'relative' }}>
        {columns.map(({ property, index }) => (
          <div
            className="db-timeline-property"
            key={property.id}
            style={{ position: 'absolute', left: index * 160, width: 160 }}
          >
            {row && values ? (
              <ReadOnlyCell row={row} property={property} value={values[property.id]} members={members} open={open} />
            ) : (
              <span>{property.name}</span>
            )}
          </div>
        ))}
      </div>
    </div>
  );
});

const scales = { day: 64, week: 20, month: 6, quarter: 2 };
/** Key of the lane that lists rows without a date. */
const UNDATED = '__undated';
/** A single-day bar is never narrower than this, so it can be grabbed. */
const MIN_BAR = 96;
/** Space between the property pane and day one, kept clear as the timeline scrolls (databases.css). */
const PANE_GAP = 8;
export function Timeline(props: ViewProps) {
  const settings = props.config.settings ?? {};
  const property =
    props.allProperties.find((p) => p.id === settings.dateProperty && p.type === 'date') ??
    props.allProperties.find((p) => p.type === 'date');
  const endProperty = props.allProperties.find((p) => p.id === settings.endDateProperty && p.type === 'date');
  const status = props.allProperties.find((p) => p.type === 'status');
  const scroll = useRef<HTMLDivElement>(null);
  const [scrollX, setScrollX] = useState(0);
  const [viewportWidth, setViewportWidth] = useState(900);
  const [collapsed, setCollapsed] = useState(new Set<string>());
  const [preview, setPreview] = useState<{ id: string; values: DatabaseRow['values'] }>();
  const drag = useRef<
    { row: DatabaseRow; mode: 'move' | 'start' | 'end'; x: number; scroll: number; delta: number } | undefined
  >(undefined);
  const zoom = settings.timelineZoom ?? 'week';
  const scale = scales[zoom];
  const showTable = settings.timelineTable !== false;
  // The pane shows whole columns, so a value is never cut at its edge. Day one starts a gap
  // further on, so a bar or its label never runs into the pane's hairline.
  const paneWidth = showTable
    ? Math.min(
        props.properties.length * 160,
        Math.max(160, Math.floor(Math.min(480, viewportWidth * 0.42) / 160) * 160),
      )
    : 0;
  const tableWidth = showTable ? paneWidth + PANE_GAP : 0;
  // What shows of the dates at a scroll position, from the pane's far side to the scroller's right edge, in the bars'
  // own pixels.
  const viewAt = (left: number) => ({ left: left + tableWidth, right: left + viewportWidth });
  const view = viewAt(scrollX);
  const panes = useRef(new Map<string, HTMLDivElement>());
  const propertyScroll = useRef(0);
  const [firstColumn, setFirstColumn] = useState(0);
  const columns = useMemo(
    () =>
      props.properties
        .slice(firstColumn, firstColumn + Math.ceil(paneWidth / 160) + 1)
        .map((property, index) => ({ property, index: index + firstColumn })),
    [props.properties, firstColumn, paneWidth],
  );
  const registerPane = useCallback((key: string, element: HTMLDivElement | null) => {
    if (element) {
      panes.current.set(key, element);
      element.scrollLeft = propertyScroll.current;
    } else panes.current.delete(key);
  }, []);
  const scrollProperties = useCallback((left: number) => {
    propertyScroll.current = left;
    for (const pane of panes.current.values()) if (Math.abs(pane.scrollLeft - left) > 1) pane.scrollLeft = left;
    setFirstColumn(Math.floor(left / 160));
  }, []);
  const propertyPane = (key: string, row?: DatabaseRow, values = row?.values) => (
    <PropertyPane
      paneKey={key}
      width={paneWidth}
      count={props.properties.length}
      columns={columns}
      row={row}
      values={values}
      members={props.members}
      open={props.open}
      register={registerPane}
      scrolled={scrollProperties}
    />
  );
  const [start, end] = timelineWindow(props.anchor);
  const totalDays = dayNumber(end) - dayNumber(start) + 1;
  const titleId = props.allProperties.find((p) => p.type === 'title')!.id;
  const group = props.allProperties.find((p) => p.id === props.config.groupBy);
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
  const [trayPage, setTrayPage] = useState(0);
  const shownTrayPage = Math.max(0, Math.min(trayPage, Math.ceil(tray.rows.length / 100) - 1));
  const entries = useMemo(() => {
    const dated = props.rows.filter((row) => timelineDates(row.values, property?.id ?? '', endProperty?.id));
    const undated = props.rows.filter((row) => !timelineDates(row.values, property?.id ?? '', endProperty?.id));
    const body = !group
      ? dated.map((row) => ({ row, key: row._id }))
      : (() => {
          const lanes = new Map<string, DatabaseRow[]>();
          for (const row of dated) {
            const key = JSON.stringify(row.values[group.id] ?? null);
            if (!lanes.has(key)) lanes.set(key, []);
            lanes.get(key)!.push(row);
          }
          return [...lanes].flatMap(([key, rows]) => [
            { key, label: presentValue(rows[0].values[group.id], group) || 'Empty' },
            ...(collapsed.has(key) ? [] : rows.map((row) => ({ row, key: row._id }))),
          ]);
        })();
    // Rows without a date are listed together at the end, with their name and status.
    const tail = undated.length
      ? [
          { key: UNDATED, label: `Undated · ${undated.length}` },
          ...(collapsed.has(UNDATED) ? [] : undated.map((row) => ({ row, key: row._id }))),
        ]
      : [];
    return [...body, ...tail];
  }, [props.rows, group, collapsed, property?.id, endProperty?.id]);
  const offset = group ? 0 : (props.offset ?? 0);
  // Virtual owns its measurements; Atlas does not use React Compiler.
  // eslint-disable-next-line react-hooks/incompatible-library
  const virtual = useVirtualizer({
    directDomUpdates: true,
    directDomUpdatesMode: 'position',
    useFlushSync: false,
    count: offset + entries.length + (props.hasMore ? 1 : 0),
    getScrollElement: () => scroll.current,
    estimateSize: () => 44,
    overscan: 8,
    paddingStart: 40,
  });
  // Every tick of the window, worked out once per zoom, so a scroll only picks the ones in view.
  const ticks = useMemo(() => {
    const label = new Intl.DateTimeFormat('en-IN', {
      ...(zoom === 'day' || zoom === 'week' ? { day: 'numeric' as const } : { year: 'numeric' as const }),
      month: 'short',
      timeZone: 'UTC',
    });
    const date = new Date(`${start}T00:00:00Z`);
    if (zoom === 'week') date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
    if (zoom === 'month' || zoom === 'quarter') date.setUTCDate(1);
    if (zoom === 'quarter') date.setUTCMonth(Math.floor(date.getUTCMonth() / 3) * 3);
    const result: { day: string; left: number; label: string }[] = [];
    while (dayNumber(date.toISOString()) < dayNumber(start) + totalDays) {
      const day = date.toISOString().slice(0, 10);
      result.push({
        day,
        left: tableWidth + (dayNumber(day) - dayNumber(start)) * scale,
        label:
          zoom === 'quarter'
            ? `Q${Math.ceil((date.getUTCMonth() + 1) / 3)} ${date.getUTCFullYear()}`
            : label.format(date),
      });
      if (zoom === 'month' || zoom === 'quarter') date.setUTCMonth(date.getUTCMonth() + (zoom === 'quarter' ? 3 : 1));
      else date.setUTCDate(date.getUTCDate() + (zoom === 'week' ? 7 : 1));
    }
    return result;
  }, [scale, start, totalDays, zoom, tableWidth]);
  useEffect(() => {
    const element = scroll.current;
    if (!element) return;
    const observer = new ResizeObserver((entries) => {
      setViewportWidth(entries[0].contentRect.width);
      setScrollX(element.scrollLeft);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const items = virtual.getVirtualItems();
  const firstIndex = items[0]?.index ?? 0;
  const lastIndex = items[items.length - 1]?.index ?? 0;
  const { loading, hasMore, loadMore, loadPrevious } = props;
  const allCollapsed = !!group && entries.every((entry) => 'label' in entry);
  useEffect(() => {
    if (loading || allCollapsed) return;
    if (firstIndex < offset) loadPrevious?.();
    else if (lastIndex >= offset + entries.length - 15 && hasMore) loadMore?.();
  }, [firstIndex, lastIndex, offset, entries.length, loading, hasMore, loadMore, loadPrevious, allCollapsed]);
  useEffect(() => {
    const element = scroll.current;
    if (element) element.scrollLeft = Math.max(0, (dayNumber(props.anchor) - dayNumber(start)) * scale - 200);
  }, [start, scale, props.anchor]);
  const name = (row: DatabaseRow) => displayValue(row.values[titleId]) || 'Untitled';
  /** A bar's dates and its place: days from the window's start, and its width in pixels. */
  const barOf = (values: DatabaseRow['values']) => {
    const dates = property && timelineDates(values, property.id, endProperty?.id);
    if (!dates) return undefined;
    const left = Math.max(0, dayNumber(dates.start) - dayNumber(start));
    const right = Math.min(totalDays, dayNumber(dates.end) - dayNumber(start) + 1);
    return { dates, left, width: Math.max(MIN_BAR, (right - left) * scale) };
  };
  // What a scroll position shows that depends on it: the ticks whose labels fit and each bar's edge chip. A scroll
  // renders the timeline again only when that changes, not at every step.
  const shownAt = (left: number) =>
    [
      ticksInView(ticks, viewAt(left))
        .map((tick) => tick.day)
        .join(),
      ...props.rows.map((row) => {
        const bar = barOf(row.values);
        return (bar && barEdge({ left: tableWidth + bar.left * scale, width: bar.width }, viewAt(left))) ?? '';
      }),
    ].join('|');
  // A scroll moves scrollX only when what shows changes, so it can trail the real position by a few pixels. Anything
  // else that draws the timeline (a row that changes, a drag, a zoom) then catches it up before the browser paints.
  useLayoutEffect(() => {
    const left = scroll.current?.scrollLeft;
    if (left !== undefined && left !== scrollX) setScrollX(left);
  });
  const pointerDown = (event: PointerEvent<HTMLButtonElement>, row: DatabaseRow, mode: 'move' | 'start' | 'end') => {
    if (!props.editable || event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { row, mode, x: event.clientX, scroll: scroll.current?.scrollLeft ?? 0, delta: 0 };
  };
  const pointerMove = (event: PointerEvent<HTMLButtonElement>) => {
    const active = drag.current;
    if (!active || !property) return;
    const element = scroll.current;
    if (element) {
      const bounds = element.getBoundingClientRect();
      if (event.clientX > bounds.right - 40) element.scrollLeft += 12;
      else if (event.clientX < bounds.left + tableWidth + 40) element.scrollLeft -= 12;
    }
    const delta = Math.round((event.clientX - active.x + (element?.scrollLeft ?? 0) - active.scroll) / scale);
    if (delta !== active.delta) {
      active.delta = delta;
      setPreview({
        id: active.row._id,
        values: timelineEdit(active.row.values, property.id, endProperty?.id, active.mode, delta),
      });
    }
  };
  const pointerUp = () => {
    const active = drag.current;
    drag.current = undefined;
    setPreview(undefined);
    if (active && active.delta && property)
      props.edit(active.row, timelineEdit(active.row.values, property.id, endProperty?.id, active.mode, active.delta));
  };
  const keyboard = (event: KeyboardEvent<HTMLButtonElement>, row: DatabaseRow, mode: 'move' | 'start' | 'end') => {
    if (event.key === 'Escape') {
      drag.current = undefined;
      setPreview(undefined);
      return;
    }
    if (!props.editable || !property || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    event.preventDefault();
    props.edit(
      row,
      timelineEdit(
        row.values,
        property.id,
        endProperty?.id,
        mode,
        (event.key === 'ArrowLeft' ? -1 : 1) * (event.shiftKey ? 7 : 1),
      ),
    );
  };
  const control = (row: DatabaseRow, mode: 'move' | 'start' | 'end') => ({
    onPointerDown: (e: PointerEvent<HTMLButtonElement>) => pointerDown(e, row, mode),
    onPointerMove: pointerMove,
    onPointerUp: pointerUp,
    onPointerCancel: () => {
      drag.current = undefined;
      setPreview(undefined);
    },
    onKeyDown: (e: KeyboardEvent<HTMLButtonElement>) => keyboard(e, row, mode),
  });
  if (!property) return <NoDateProperty view="timeline" onAdd={props.addProperty} />;
  return (
    <div className="db-timeline">
      <div className="db-timeline-toolbar db-controls">
        <Button
          size="sm"
          variant="secondary"
          onClick={() => {
            const today = localDay();
            props.setAnchor(today);
            glideTo(scroll.current, { left: (dayNumber(today) - dayNumber(start)) * scale - 200 });
          }}
        >
          Today
        </Button>
        <Hint label="Previous dates">
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label="Previous dates"
            onClick={() =>
              props.setAnchor(
                shiftDay(props.anchor, -Math.max(1, Math.floor((scroll.current?.clientWidth ?? 700) / scale))),
              )
            }
          >
            <ChevronLeft />
          </Button>
        </Hint>
        <Hint label="Next dates">
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label="Next dates"
            onClick={() =>
              props.setAnchor(
                shiftDay(props.anchor, Math.max(1, Math.floor((scroll.current?.clientWidth ?? 700) / scale))),
              )
            }
          >
            <ChevronRight />
          </Button>
        </Hint>
      </div>
      <div className="db-timeline-layout">
        <div
          ref={scroll}
          onScroll={(event) => {
            const left = event.currentTarget.scrollLeft;
            if (shownAt(left) !== shownAt(scrollX)) setScrollX(left);
          }}
          className="db-timeline-scroll"
          tabIndex={0}
          role="region"
          aria-label="Timeline. Arrow keys scroll; focused bars move one day, Shift moves one week"
          onDragOver={(event) => {
            if (props.editable) event.preventDefault();
          }}
          onDrop={(event) => {
            event.preventDefault();
            const row = tray.rows.find((r) => r._id === event.dataTransfer.getData('atlas-timeline-row'));
            const element = scroll.current;
            if (!row || !element || !props.editable) return;
            const index = Math.max(
              0,
              Math.min(
                totalDays - 1,
                Math.floor(
                  (event.clientX - element.getBoundingClientRect().left + element.scrollLeft - tableWidth) / scale,
                ),
              ),
            );
            props.edit(row, {
              [property.id]: { start: shiftDay(start, index) },
              ...(endProperty ? { [endProperty.id]: { start: shiftDay(start, index) } } : {}),
            });
          }}
        >
          <div
            ref={virtual.containerRef}
            style={
              {
                'width': tableWidth + totalDays * scale,
                // As tall as the scroller at least, so the today line runs to the bottom however few the rows.
                'minHeight': '100%',
                'position': 'relative',
                '--timeline-pane': `${paneWidth}px`,
                '--timeline-inset': `${tableWidth}px`,
              } as CSSProperties
            }
          >
            <div className="db-timeline-header" style={{ width: tableWidth + totalDays * scale }}>
              {showTable && propertyPane('header')}
              {ticksInView(ticks, view).map((tick) => (
                <span key={tick.day} className="db-timeline-tick" style={{ left: tick.left }}>
                  {tick.label}
                </span>
              ))}
            </div>
            <div
              className="db-timeline-today"
              aria-label="Today"
              style={{
                left: tableWidth + (dayNumber(localDay()) - dayNumber(start)) * scale,
              }}
            />
            {items.map((item) => {
              const entry = entries[item.index - offset];
              if (!entry)
                return (
                  <div
                    key={item.index}
                    data-index={item.index}
                    ref={virtual.measureElement}
                    className="db-timeline-row flex items-center px-3"
                    style={{ height: item.size }}
                  >
                    <Skeleton className="h-3" style={{ width: barWidth(item.index) }} />
                  </div>
                );
              if ('label' in entry)
                return (
                  <div
                    key={entry.key}
                    data-index={item.index}
                    ref={virtual.measureElement}
                    className="db-timeline-lane"
                    style={{ height: item.size }}
                  >
                    <Button
                      variant="ghost"
                      size="xs"
                      aria-expanded={!collapsed.has(entry.key)}
                      onClick={() =>
                        setCollapsed((old) => {
                          const next = new Set(old);
                          if (next.has(entry.key)) next.delete(entry.key);
                          else next.add(entry.key);
                          return next;
                        })
                      }
                    >
                      {collapsed.has(entry.key) ? (
                        <ChevronRight aria-hidden className="text-faint-foreground" />
                      ) : (
                        <ChevronDown aria-hidden className="text-faint-foreground" />
                      )}
                      {entry.label}
                    </Button>
                  </div>
                );
              const row = entry.row;
              const values = preview?.id === row._id ? { ...row.values, ...preview.values } : row.values;
              const bar = barOf(values);
              if (!bar)
                return (
                  <div
                    key={row._id}
                    data-index={item.index}
                    ref={virtual.measureElement}
                    className="db-timeline-row db-timeline-undated"
                    style={{ height: item.size }}
                  >
                    <Button
                      variant="ghost"
                      size="sm"
                      className="db-timeline-undated-name"
                      onClick={() => props.open(row)}
                    >
                      {name(row)}
                    </Button>
                    {status && values[status.id] != null && (
                      <span className="db-timeline-undated-status">{displayValue(values[status.id], status)}</span>
                    )}
                    <span className="db-timeline-undated-note">No date set</span>
                  </div>
                );
              const { dates, left, width } = bar;
              const label = name(row);
              const edge = barEdge({ left: tableWidth + left * scale, width }, view);
              return (
                <div
                  key={row._id}
                  data-index={item.index}
                  ref={virtual.measureElement}
                  className="db-timeline-row"
                  style={{ height: item.size }}
                >
                  {showTable && propertyPane(row._id, row, values)}
                  <div
                    className="db-timeline-bar"
                    style={{ left: tableWidth + left * scale, width }}
                    title={`${label} · ${dates.start} → ${dates.end}`}
                  >
                    <Button
                      variant="ghost"
                      {...control(row, 'start')}
                      className="db-timeline-edge"
                      disabled={!props.editable}
                      aria-label={`Change start of ${name(row)}`}
                    />
                    <Button
                      variant="ghost"
                      {...control(row, 'move')}
                      className="db-timeline-move"
                      aria-label={`Move ${label}`}
                      onDoubleClick={() => props.open(row)}
                    >
                      <span className="db-timeline-label">{label}</span>
                    </Button>
                    <Button
                      variant="ghost"
                      onClick={() => props.open(row)}
                      aria-label={`Open ${name(row)}`}
                      className="db-timeline-open"
                    >
                      <ArrowUpRight aria-hidden />
                    </Button>
                    <Button
                      variant="ghost"
                      {...control(row, 'end')}
                      className="db-timeline-edge"
                      disabled={!props.editable}
                      aria-label={`Change end of ${name(row)}`}
                    />
                    <Button
                      variant="ghost"
                      className="db-timeline-phone"
                      aria-label={`Open ${name(row)}`}
                      onClick={() => props.open(row)}
                    >
                      <span className="db-timeline-label">{label}</span>
                    </Button>
                  </div>
                  {edge && (
                    // Out of view, or only a sliver in it: a chip at that edge names the row and scrolls to it.
                    <Button
                      variant="secondary"
                      size="xs"
                      className="db-timeline-edge-chip"
                      data-side={edge}
                      aria-label={`Scroll to ${label}`}
                      onClick={(event) => {
                        // The chip goes once its bar is in view, so the bar takes the focus first.
                        shownBarControl(event.currentTarget.closest('.db-timeline-row'))?.focus({
                          preventScroll: true,
                        });
                        glideTo(scroll.current, { left: Math.max(0, left * scale - 40) });
                      }}
                    >
                      {edge === 'before' && <ChevronLeft aria-hidden />}
                      <span className="truncate">{label}</span>
                      {edge === 'after' && <ChevronRight aria-hidden />}
                    </Button>
                  )}
                </div>
              );
            })}
          </div>
        </div>
        <aside className="db-timeline-tray" aria-label="Rows without dates">
          <h3 className="flex h-8 items-center gap-2 text-sm font-medium">
            Undated <span className="font-normal text-subtle-foreground tabular-nums">{tray.metadata?.total ?? 0}</span>
          </h3>
          {tray.rows.slice(shownTrayPage * 100, (shownTrayPage + 1) * 100).map((row) => (
            <div
              key={row._id}
              className="db-timeline-tray-item"
              draggable={props.editable}
              onDragStart={(event) => event.dataTransfer.setData('atlas-timeline-row', row._id)}
            >
              <Hint label={name(row)}>
                <Button
                  variant="ghost"
                  size="sm"
                  className="min-w-0 flex-1 justify-start"
                  onClick={() => props.open(row)}
                >
                  <span className="truncate">{name(row)}</span>
                </Button>
              </Hint>
              {props.editable && (
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() =>
                    props.edit(row, {
                      [property.id]: { start: props.anchor },
                      ...(endProperty ? { [endProperty.id]: { start: props.anchor } } : {}),
                    })
                  }
                >
                  Schedule
                </Button>
              )}
            </div>
          ))}
          {(shownTrayPage > 0 || tray.offset > 0) && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                if (shownTrayPage > 0) setTrayPage(shownTrayPage - 1);
                else tray.loadPrevious();
              }}
            >
              Earlier
            </Button>
          )}
          {(tray.hasMore || (shownTrayPage + 1) * 100 < tray.rows.length) && (
            <Button
              size="sm"
              variant="ghost"
              disabled={tray.loading}
              onClick={() => {
                if ((shownTrayPage + 1) * 100 >= tray.rows.length) tray.loadMore();
                setTrayPage(Math.min(9, shownTrayPage + 1));
              }}
            >
              More undated rows
            </Button>
          )}
          {!tray.metadata && (
            <div className="grid gap-2" aria-hidden>
              <Skeleton className="h-9" />
              <Skeleton className="h-9" />
            </div>
          )}
        </aside>
      </div>
      {!props.rows.length && !props.loading && (
        <p className="p-4 text-base text-muted-foreground">
          No dated rows in this period. Drag a row from Undated or choose another year.
        </p>
      )}
    </div>
  );
}
