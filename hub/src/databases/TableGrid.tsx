import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { getCoreRowModel, useReactTable } from '@tanstack/react-table';
import { toast } from 'sonner';
import { CanvasRows } from './CanvasRows';
import { nestedRows } from '../../shared/databaseHierarchy';
import { useMutation } from 'convex/react';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Avatar } from '@/shell/Avatar';
import { ChevronDown, ChevronRight, Plus } from 'lucide-react';
import { Checkbox } from '@/components/ui/checkbox';
import { Hint } from '@/components/Hint';
import { useIsMobile } from '@/hooks/use-mobile';
import { bounds, copyRange, pasteRange, type Coordinate } from './clipboard';
import { optionTone } from './optionTone';
import { gridLabels } from './gridLabels';
import { presentValue, totalLabel, type CellMember } from './presentation';
import {
  COLUMN_WIDTH,
  NAME_COLUMN_WIDTH,
  ROW_HEIGHT,
  layoutRows,
  titleIndent,
  type RowLayout,
  type TextMeasure,
} from './rowLayout';
import { PropertyIcon } from './PropertyIcon';
import { BulkBar } from './BulkActions';
import { SelectCheck } from '@/components/SelectionBar';
import { useChecked } from '@/lib/selection';
import {
  automatic,
  displayValue,
  type CellValue,
  groupId,
  groupLabel,
  type DatabaseRow,
  type Property,
  type Values,
  type ViewConfig,
  type ViewResult,
} from '../../shared/databases';
import { composing } from '@/lib/keys';
import { toastError } from '@/lib/errors';

/** Text width in the grid's font. The canvas painter and this measure use the same font, so a title wraps the same way in both. */
function measureIn(font: string): TextMeasure {
  const context = document.createElement('canvas').getContext('2d');
  if (!context) return (text) => text.length * 7;
  context.font = font;
  return (text) => context.measureText(text).width;
}

/** Rows hidden by a collapsed group or subtree; paste must not write into them. */
export type HiddenRows = { groups: Set<string>; items: Set<string> };

type Props = {
  databaseId?: Id<'databases'>;
  rows: DatabaseRow[];
  offset: number;
  properties: Property[];
  config: ViewConfig;
  metadata: ViewResult;
  editable: boolean;
  members: CellMember[];
  loading: boolean;
  hasMore: boolean;
  loadMore: () => void;
  /** Adds a row: the "New row" line under the last row. Only for someone who may add rows. */
  onNew?: () => void;
  /** Adds a property: the "+" after the last column's header. Only for someone who may change properties. */
  onAddProperty?: () => void;
  newRow?: DatabaseRow | null;
  onLeaveNewRow?: () => void;
  edit: (row: DatabaseRow, values: Values) => void;
  paste: (rows: DatabaseRow[], start: number, values: Values[], hidden: HiddenRows) => void;
  open: (row: DatabaseRow) => void;
  configure: (config: ViewConfig) => void;
  upload?: (row: DatabaseRow, property: Property, files: File[]) => void;
  /** Bulk actions on checked rows. Without them the table has no row checkboxes' actions, only the count. */
  bulk?: {
    set: (rows: DatabaseRow[], values: Values) => Promise<void>;
    archive: (rows: DatabaseRow[]) => Promise<void>;
    duplicate: (rows: DatabaseRow[]) => Promise<void>;
    /** For Delete forever, which asks the server what goes. */
    workspaceId: Id<'workspaces'>;
  };
};

/** Selection is stored by row id, so an insert or reorder elsewhere moves it with its record. */
function resolveCoordinate(c: Coordinate, rows: DatabaseRow[]): Coordinate {
  const index = c.id ? rows.findIndex((r) => r._id === c.id) : -1;
  const row = index >= 0 ? index : Math.max(0, Math.min(c.row, rows.length - 1));
  return { row, column: c.column, id: rows[row]?._id };
}

/**
 * Space after the last column, in the header, the rows and the totals alike: room for the add-property button, and
 * the table's right padding when there is none.
 */
export const GRID_TRAIL = 40;

export function TableGrid({
  databaseId,
  rows: inputRows,
  offset,
  properties,
  config,
  metadata,
  editable,
  members,
  loading,
  hasMore,
  loadMore,
  onNew,
  onAddProperty,
  newRow,
  onLeaveNewRow,
  edit,
  paste,
  open,
  configure,
  upload,
  bulk,
}: Props) {
  const mobile = useIsMobile();
  const [collapsedItems, setCollapsedItems] = useState<Set<string>>(new Set());
  const setParent = useMutation(api.databaseSubitems.setParent);
  const toggleItem = (id: string) =>
    setCollapsedItems((old) => {
      const next = new Set(old);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const scroll = useRef<HTMLDivElement>(null);
  const cellPrefix = `dbcell-${useId()}`;
  const [anchorState, setAnchor] = useState<Coordinate>({ row: 0, column: 0 });
  const [endState, setEnd] = useState<Coordinate>(anchorState);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [resizeWidths, setResizeWidths] = useState<Record<string, number>>({});
  // No cell is active until the grid is clicked or reached by keyboard, so a fresh table shows no controls.
  const [engaged, setEngaged] = useState(false);
  const { checked, toggle, all, clear: clearChecked } = useChecked();
  const resizing = useRef(false);
  // Titles are measured in the loaded font, so the layout is redone once the fonts arrive.
  const [fontEpoch, setFontEpoch] = useState(0);
  useEffect(() => {
    let live = true;
    void document.fonts.ready.then(() => {
      if (live) setFontEpoch((n) => n + 1);
    });
    return () => {
      live = false;
    };
  }, []);
  const previousOffset = useRef(offset);
  const rows = useMemo(() => {
    const nested = nestedRows(inputRows, collapsedItems);
    const visible = config.groupBy
      ? nested.filter((r) => r.contextOnly || !collapsed.has(groupId(r.values[config.groupBy!])))
      : nested;
    // Keep the new row available while naming it, even outside the loaded pages or current filter.
    return newRow && !visible.some((row) => row._id === newRow._id) ? [...visible, newRow] : visible;
  }, [inputRows, config.groupBy, collapsed, collapsedItems, newRow]);
  const titleIndex = properties.findIndex((p) => p.type === 'title');
  const anchor = useMemo(() => resolveCoordinate(anchorState, rows), [anchorState, rows]);
  const end = useMemo(() => resolveCoordinate(endState, rows), [endState, rows]);
  const columns = useMemo(
    () =>
      properties.map((p) => ({
        id: p.id,
        accessorFn: (r: DatabaseRow) => r.values[p.id],
        size: resizeWidths[p.id] ?? config.widths?.[p.id] ?? (p.type === 'title' ? NAME_COLUMN_WIDTH : COLUMN_WIDTH),
      })),
    [properties, config.widths, resizeWidths],
  );
  // Each row's height (a title that wraps to two lines is taller) and the title's lines, from one pass.
  const titleWidth = titleIndex >= 0 ? (columns[titleIndex]?.size ?? NAME_COLUMN_WIDTH) : 0;
  const tree = rows.some((r) => r.hasChildren || (r.ancestors?.length ?? 0) > 0);
  const layout: RowLayout = useMemo(() => {
    const titles = titleIndex >= 0 ? gridLabels(members) : undefined;
    const measure = measureIn(`13px ${getComputedStyle(document.body).fontFamily}`);
    return layoutRows(
      rows.map((row) => ({
        title: titles && titleIndex >= 0 ? titles(row, properties[titleIndex]) : null,
        indent: titleIndent(row.ancestors?.length ?? 0, tree),
      })),
      titleWidth,
      measure,
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps -- fontEpoch re-measures once the web fonts load.
  }, [rows, members, properties, titleIndex, titleWidth, tree, fontEpoch]);
  // Rows that left the top of the page (or joined it) move the scroll position by their own heights.
  const previousHeights = useRef<number[]>([]);
  useLayoutEffect(() => {
    const delta = offset - previousOffset.current;
    previousOffset.current = offset;
    if (scroll.current && delta !== 0) {
      const source = delta > 0 ? previousHeights.current : layout.heights;
      let pixels = 0;
      for (let i = 0; i < Math.abs(delta); i++) pixels += source[i] ?? ROW_HEIGHT;
      scroll.current.scrollTop += delta > 0 ? -pixels : pixels;
    }
  }, [offset, layout.heights]);
  useLayoutEffect(() => {
    previousHeights.current = layout.heights;
  });
  // Atlas does not enable React Compiler; TanStack manages its own table state.
  // eslint-disable-next-line react-hooks/incompatible-library
  const table = useReactTable({ data: rows, columns, getCoreRowModel: getCoreRowModel() });
  const allColumns = table.getAllColumns();
  const rowModel = table.getRowModel().rows;
  const virtualRows = useVirtualizer({
    count: rowModel.length,
    getScrollElement: () => scroll.current,
    estimateSize: (index) => layout.heights[index] ?? ROW_HEIGHT,
    overscan: 2,
    useFlushSync: false,
  });
  const virtualColumns = useVirtualizer({
    horizontal: true,
    count: allColumns.length,
    getScrollElement: () => scroll.current,
    estimateSize: (i) => columns[i]?.size ?? COLUMN_WIDTH,
    overscan: 2,
    useFlushSync: false,
  });
  const gridWidths = useMemo(() => columns.map((c) => c.size), [columns]);
  // Column sizes change while the grid is open (resize, saved widths); drop the cached measurements.
  useLayoutEffect(() => {
    virtualColumns.measure();
  }, [gridWidths, virtualColumns]);
  const range = useMemo(() => bounds(anchor, end), [anchor, end]);
  const rowItems = virtualRows.getVirtualItems();
  const last = rowItems[rowItems.length - 1]?.index ?? 0;
  const newRowId = newRow?._id;
  const newIndex = newRowId ? rows.findIndex((row) => row._id === newRowId) : -1;
  const editingNew = useRef<string>(undefined);
  useLayoutEffect(() => {
    if (!newRowId || newIndex < 0 || titleIndex < 0 || editingNew.current === newRowId) return;
    const frame = requestAnimationFrame(() => {
      const cell = { row: newIndex, column: titleIndex, id: newRowId };
      setEngaged(true);
      setAnchor(cell);
      setEnd(cell);
      virtualRows.scrollToIndex(newIndex, { align: 'end' });
      virtualColumns.scrollToIndex(titleIndex);
    });
    return () => cancelAnimationFrame(frame);
  }, [newRowId, newIndex, titleIndex, virtualRows, virtualColumns]);
  const newCellMounted =
    engaged && end.id === newRowId && end.column === titleIndex && rowItems.some((item) => item.index === newIndex);
  useLayoutEffect(() => {
    if (!newRowId || !newCellMounted || editingNew.current === newRowId) return;
    const button = scroll.current?.querySelector<HTMLButtonElement>(
      `[data-cell="${newIndex}:${titleIndex}"] .db-cell-edit`,
    );
    if (!button) return;
    editingNew.current = newRowId;
    button.click();
  }, [newRowId, newIndex, newCellMounted, titleIndex]);
  // Load the next page only when the visible rows overflow the viewport and the user is near the end.
  // A collapsed group that hides every loaded row must not keep pulling pages.
  useEffect(() => {
    const element = scroll.current;
    if (!hasMore || loading || !element || newRowId) return;
    const overflows = layout.total > element.clientHeight;
    if (overflows && last >= rows.length - 40) loadMore();
  }, [hasMore, loading, last, rows.length, layout.total, loadMore, newRowId]);
  const frozen = config.frozen ?? 1;
  const visibleColumns = [
    ...new Set([
      ...Array.from({ length: Math.min(frozen, allColumns.length) }, (_, i) => i),
      ...virtualColumns.getVirtualItems().map((v) => v.index),
    ]),
  ].sort((a, b) => a - b);
  const startOf = (index: number) => columns.slice(0, index).reduce((sum, c) => sum + c.size, 0);
  const select = (next: Coordinate, extend = false) => {
    setEngaged(true);
    const withId = { ...next, id: rows[next.row]?._id };
    if (!extend) setAnchor(withId);
    setEnd(withId);
  };
  const focus = (next: Coordinate, extend = false) => {
    next.row = Math.max(0, Math.min(rows.length - 1, next.row));
    next.column = Math.max(0, Math.min(properties.length - 1, next.column));
    select(next, extend);
    virtualRows.scrollToIndex(next.row);
    virtualColumns.scrollToIndex(next.column);
  };
  // Checked rows that are still loaded; an archived row drops out of the count by itself.
  const checkable = rows.filter((r) => !r.contextOnly);
  const checkedRows = checkable.filter((r) => checked.has(r._id));
  const toggleCheck = (index: number, range: boolean) =>
    toggle(
      rows.map((r) => (r.contextOnly ? '' : r._id)),
      index,
      range,
    );
  const allChecked = checkable.length > 0 && checkedRows.length === checkable.length;
  const titleProperty = properties.find((p) => p.type === 'title');
  const titleOf = (r: DatabaseRow) => (titleProperty && displayValue(r.values[titleProperty.id])) || 'Untitled';
  const bulkBar = checkedRows.length > 0 && (
    <BulkBar
      count={checkedRows.length}
      properties={properties}
      members={members}
      editable={editable && !!bulk}
      onSet={async (property: Property, value: CellValue) => {
        await bulk?.set(checkedRows, { [property.id]: value });
      }}
      onArchive={async () => {
        await bulk?.archive(checkedRows);
        clearChecked();
      }}
      onDuplicate={async () => {
        await bulk?.duplicate(checkedRows);
        clearChecked();
      }}
      forever={
        bulk && {
          workspaceId: bulk.workspaceId,
          rows: checkedRows.map((r) => ({ id: r._id, name: titleOf(r) })),
        }
      }
      onClear={clearChecked}
    />
  );
  const group = config.groupBy && properties.find((p) => p.id === config.groupBy);
  const hidden: HiddenRows = { groups: collapsed, items: collapsedItems };
  const styles = (index: number) => ({
    width: columns[index].size,
    left: startOf(index),
    ...(index < frozen ? { position: 'sticky' as const, zIndex: 3 } : { position: 'absolute' as const }),
  });
  // Horizontal overflow gets a fade on the right edge; it disappears at the end of the scroll.
  const [moreRight, setMoreRight] = useState(false);
  useEffect(() => {
    const element = scroll.current;
    if (!element) return;
    const update = () => setMoreRight(element.scrollLeft + element.clientWidth < element.scrollWidth - 4);
    update();
    element.addEventListener('scroll', update, { passive: true });
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => {
      element.removeEventListener('scroll', update);
      observer.disconnect();
    };
  }, [columns.length, mobile]);
  const footer = <RowsFooter hasMore={hasMore} loading={loading} loadMore={loadMore} />;
  if (mobile) {
    return (
      <div data-selecting={checkedRows.length ? '' : undefined}>
        {group && <GroupChips metadata={metadata} group={group} collapsed={collapsed} setCollapsed={setCollapsed} />}
        <CardList
          rows={rows}
          properties={properties}
          members={members}
          open={open}
          hasMore={hasMore}
          loadMore={loadMore}
          loading={loading}
          // A phone ticks cards as a computer ticks rows (KOB-146), and the bar sits above the bottom bar.
          ticks={editable && bulk ? { checked, onCheck: toggleCheck } : undefined}
          onNew={onNew}
        />
        {bulkBar && <div className="db-phone-select">{bulkBar}</div>}
      </div>
    );
  }
  const hasTotals = !!config.totals && Object.keys(config.totals).length > 0;
  return (
    <div className="db-table">
      {group && <GroupChips metadata={metadata} group={group} collapsed={collapsed} setCollapsed={setCollapsed} />}
      <div
        className={`db-grid-frame ${moreRight ? 'db-grid-frame-more' : ''}`}
        data-more-right={moreRight || undefined}
      >
        <div
          ref={scroll}
          className="db-grid"
          role="treegrid"
          aria-label="Database table"
          aria-rowcount={inputRows.some((r) => r.contextOnly) ? -1 : metadata.total + 1}
          aria-colcount={properties.length}
          aria-activedescendant={
            engaged && rows[end.row] && rowItems.some((v) => v.index === end.row) && properties[end.column]
              ? `${cellPrefix}-${rows[end.row]._id}-${properties[end.column].id}`
              : undefined
          }
          tabIndex={0}
          onFocus={(event) => {
            if (event.target === event.currentTarget) setEngaged(true);
          }}
          onBlur={(event) => {
            if (newRowId && editingNew.current === newRowId && !event.currentTarget.contains(event.relatedTarget))
              onLeaveNewRow?.();
          }}
          onKeyDown={(event) => {
            if (event.target !== event.currentTarget || composing(event)) return;
            // A modifier on its own (Shift for a range of checkboxes) does not activate a cell.
            if (['Shift', 'Control', 'Alt', 'Meta'].includes(event.key)) return;
            if (!engaged) {
              setEngaged(true);
              if (event.key.startsWith('Arrow')) {
                event.preventDefault();
                return;
              }
            }
            if (event.key === 'Escape' && checked.size) {
              event.preventDefault();
              clearChecked();
              return;
            }
            // Shift+Space ticks the active row, as spreadsheets select a row.
            if (event.key === ' ' && event.shiftKey && rows[end.row] && !rows[end.row].contextOnly) {
              event.preventDefault();
              toggleCheck(end.row, false);
              return;
            }
            const current = rows[end.row];
            // With every property hidden there is no active cell; nothing below may index into properties.
            if (!current || !properties[end.column]) return;
            if (properties[end.column].type === 'title') {
              if (event.key === 'ArrowLeft' && current.hasChildren && !collapsedItems.has(current._id)) {
                event.preventDefault();
                toggleItem(current._id);
                return;
              }
              if (event.key === 'ArrowRight' && current.hasChildren && collapsedItems.has(current._id)) {
                event.preventDefault();
                toggleItem(current._id);
                return;
              }
              if ((event.key === 'F10' && event.shiftKey) || event.key === 'ContextMenu') {
                event.preventDefault();
                scroll.current?.querySelector<HTMLButtonElement>('[data-row-actions]')?.click();
                requestAnimationFrame(() =>
                  document.querySelector<HTMLElement>('[data-slot="dropdown-menu-content"] [role="menuitem"]')?.focus(),
                );
                return;
              }
            }
            if (
              event.key === 'Tab' &&
              !event.shiftKey &&
              editable &&
              databaseId &&
              properties[end.column].type === 'title' &&
              !current.parentId &&
              Date.now() - current._creationTime < 60000 &&
              rows[end.row - 1]
            ) {
              event.preventDefault();
              void setParent({
                databaseId,
                rowId: current._id as Id<'databaseRows'>,
                parentId: rows[end.row - 1]._id as Id<'databaseRows'>,
              }).catch(toastError);
              return;
            }
            const next = { ...end };
            if (event.key === 'ArrowDown') next.row++;
            else if (event.key === 'ArrowUp') next.row--;
            else if (event.key === 'ArrowLeft') next.column--;
            else if (event.key === 'ArrowRight') next.column++;
            else if (event.key === 'Tab') {
              next.column += event.shiftKey ? -1 : 1;
              if (next.column >= properties.length) {
                next.column = 0;
                next.row++;
              } else if (next.column < 0) {
                next.column = properties.length - 1;
                next.row--;
              }
              // At either edge of the table, let focus leave the grid instead of trapping it.
              if (next.row < 0 || next.row >= rows.length) return;
            } else if (event.key === 'Home') next.column = 0;
            else if (event.key === 'End') next.column = properties.length - 1;
            else if (event.key === 'Enter') {
              event.preventDefault();
              if (properties[end.column].type === 'relation' && !event.ctrlKey && !event.metaKey) {
                const cell = scroll.current?.querySelector<HTMLElement>(`[data-cell="${end.row}:${end.column}"]`);
                const picker = cell?.querySelector<HTMLElement>('button[aria-label]');
                if (picker) picker.click();
                else cell?.querySelector<HTMLElement>('a')?.focus();
              } else if (!editable || automatic(properties[end.column].type) || event.ctrlKey || event.metaKey)
                open(current);
              // A name's cell also holds the row's tick box (.db-row-check), which comes first: Enter edits the name.
              else
                scroll.current
                  ?.querySelector<HTMLElement>(
                    `[data-cell="${end.row}:${end.column}"] .db-cell-edit, [data-cell="${end.row}:${end.column}"] button[aria-label^="Edit "], [data-cell="${end.row}:${end.column}"] [role="checkbox"]:not(.db-row-check [role="checkbox"])`,
                  )
                  ?.click();
              return;
            } else return;
            event.preventDefault();
            focus(next, event.shiftKey && event.key !== 'Tab');
          }}
          onCopy={(event) => {
            if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;
            event.preventDefault();
            event.clipboardData.setData('text/plain', copyRange(rows, properties, anchor, end, members, databaseId));
          }}
          onPaste={(event) => {
            if (!editable || event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement)
              return;
            event.preventDefault();
            try {
              paste(
                rows,
                range.top,
                pasteRange(event.clipboardData.getData('text/plain'), properties, range.left, members, databaseId),
                hidden,
              );
            } catch (e) {
              toast.error((e as Error).message);
            }
          }}
        >
          <div
            className="db-grid-header"
            role="row"
            style={{ width: virtualColumns.getTotalSize() + GRID_TRAIL }}
          >
            {visibleColumns.map((i) => (
              <div
                role="columnheader"
                data-header={properties[i].id}
                className="db-column-header"
                key={properties[i].id}
                style={styles(i)}
                draggable={editable}
                onDragStart={(e) => {
                  // A drag that starts on the resize handle resizes; it must not also move the column.
                  if (resizing.current) {
                    e.preventDefault();
                    return;
                  }
                  e.dataTransfer.setData('text/atlas-property', properties[i].id);
                }}
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  const id = e.dataTransfer.getData('text/atlas-property');
                  const ids = properties.map((p) => p.id).filter((p) => p !== id);
                  if (properties.some((p) => p.id === id)) {
                    ids.splice(i, 0, id);
                    configure({ ...config, visibleProperties: ids });
                  }
                }}
              >
                {properties[i].type === 'title' && (
                  <span className="db-row-check">
                    <Checkbox
                      aria-label={allChecked ? 'Clear selection' : 'Select all loaded rows'}
                      checked={allChecked}
                      indeterminate={checkedRows.length > 0 && !allChecked}
                      onCheckedChange={() => (allChecked ? clearChecked() : all(checkable.map((r) => r._id)))}
                    />
                  </span>
                )}
                <PropertyIcon type={properties[i].type} className="db-header-icon" />
                <span className="truncate">{properties[i].name}</span>
                <div
                  className="db-resize"
                  role="separator"
                  aria-orientation="vertical"
                  aria-label={`Resize ${properties[i].name}`}
                  onPointerDown={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    resizing.current = true;
                    const x = e.clientX;
                    const width = columns[i].size;
                    const clamp = (value: number) => Math.max(60, Math.min(1000, value));
                    const move = (e: PointerEvent) => {
                      const next = clamp(width + e.clientX - x);
                      setResizeWidths((current) => ({ ...current, [properties[i].id]: next }));
                    };
                    const up = (e: PointerEvent) => {
                      resizing.current = false;
                      document.removeEventListener('pointermove', move);
                      configure({
                        ...config,
                        widths: { ...config.widths, [properties[i].id]: clamp(width + e.clientX - x) },
                      });
                    };
                    document.addEventListener('pointermove', move);
                    document.addEventListener('pointerup', up, { once: true });
                  }}
                />
              </div>
            ))}
            {onAddProperty && (
              <span className="db-add-column" style={{ left: virtualColumns.getTotalSize() }}>
                <Hint label="Add property">
                  <Button variant="ghost" size="icon-sm" aria-label="Add property" onClick={onAddProperty}>
                    <Plus />
                  </Button>
                </Hint>
              </span>
            )}
          </div>
          <CanvasRows
            databaseId={databaseId}
            cellPrefix={cellPrefix}
            scroll={scroll}
            rows={rows}
            layout={layout}
            properties={properties}
            widths={gridWidths}
            trailing={GRID_TRAIL}
            frozen={frozen}
            offset={offset}
            indexes={rowItems.map((v) => v.index)}
            visibleColumns={visibleColumns}
            end={end}
            range={range}
            members={members}
            editable={editable}
            newRowId={newRowId}
            onLeaveNewRow={onLeaveNewRow}
            edit={edit}
            open={open}
            upload={upload}
            collapsedItems={collapsedItems}
            toggleItem={toggleItem}
            select={select}
            checked={checked}
            toggleCheck={toggleCheck}
            engaged={engaged}
            tree={tree}
          />
          {onNew && (
            <div className="db-new-row">
              <Button variant="ghost" size="sm" onClick={onNew}>
                <Plus />
                New row
              </Button>
            </div>
          )}
          {hasTotals && (
            <div className="db-grid-totals" role="row" style={{ width: virtualColumns.getTotalSize() + GRID_TRAIL }}>
              {visibleColumns.map((i) => (
                <div className="db-grid-cell" role="gridcell" key={properties[i].id} style={styles(i)}>
                  {config.totals?.[properties[i].id]
                    ? `${totalLabel(config.totals[properties[i].id])}: ${metadata.aggregates[properties[i].id] == null ? '—' : config.totals[properties[i].id] === 'count' ? metadata.aggregates[properties[i].id]!.toLocaleString('en-IN') : presentValue(metadata.aggregates[properties[i].id], properties[i])}`
                    : ''}
                </div>
              ))}
            </div>
          )}
        </div>
        {bulkBar}
      </div>
      {footer}
    </div>
  );
}

/** One chip per group: its value and count. A click folds the group away or brings it back. */
export function GroupChips({
  metadata,
  group,
  collapsed,
  setCollapsed,
}: {
  metadata: ViewResult;
  group: Property;
  collapsed: Set<string>;
  setCollapsed: (update: (current: Set<string>) => Set<string>) => void;
}) {
  return (
    <div className="db-group-chips" role="group" aria-label={`Groups by ${group.name}`}>
      {metadata.groups.map((g) => {
        const key = groupId(g.value);
        const tone =
          group.type === 'select' || group.type === 'status'
            ? optionTone(group.settings?.options?.find((o) => o.id === g.value)?.color)
            : 'neutral';
        return (
          <Button
            key={key}
            variant="ghost"
            size="xs"
            className="db-group-chip"
            aria-expanded={!collapsed.has(key)}
            onClick={() =>
              setCollapsed((current) => {
                const next = new Set(current);
                if (next.has(key)) next.delete(key);
                else next.add(key);
                return next;
              })
            }
          >
            {collapsed.has(key) ? (
              <ChevronRight aria-hidden className="text-faint-foreground" />
            ) : (
              <ChevronDown aria-hidden className="text-faint-foreground" />
            )}
            <Badge tone={tone} dot={false} className="max-w-48 truncate">
              {groupLabel(g.value, group) || 'Empty'}
            </Badge>
            <span className="text-subtle-foreground tabular-nums">{g.count}</span>
          </Button>
        );
      })}
      {metadata.groupsTruncated && (
        <span className="text-xs text-muted-foreground">
          +{(metadata.groupsTotal - metadata.groups.length).toLocaleString('en-IN')} more groups
        </span>
      )}
    </div>
  );
}

/** Under a view's rows while more are on the server: Load more. Every loaded row shows, so there is no count. */
export function RowsFooter({
  hasMore,
  loading,
  loadMore,
}: {
  hasMore: boolean;
  loading: boolean;
  loadMore: () => void;
}) {
  if (!hasMore) return null;
  return (
    <div className="db-table-footer">
      <Button variant="ghost" size="sm" disabled={loading} onClick={loadMore}>
        Load more
      </Button>
    </div>
  );
}

/**
 * Phone table: each row becomes a card. The status pill comes first, then the title, then up to three
 * more fields. People show their avatar and name, as they do in the table.
 */
function CardList({
  rows,
  properties,
  members,
  open,
  hasMore,
  loadMore,
  loading,
  ticks,
  onNew,
}: {
  rows: DatabaseRow[];
  properties: Property[];
  members: CellMember[];
  open: (row: DatabaseRow) => void;
  hasMore: boolean;
  loadMore: () => void;
  loading: boolean;
  ticks?: { checked: ReadonlySet<string>; onCheck: (index: number, range: boolean) => void };
  onNew?: () => void;
}) {
  const title = properties.find((p) => p.type === 'title');
  const status = properties.find((p) => p.type === 'status') ?? properties.find((p) => p.type === 'select');
  const details = properties.filter((p) => p !== title && p !== status).slice(0, 3);
  const label = useMemo(() => gridLabels(members), [members]);
  return (
    <div className="db-card-list">
      <ul aria-label="Database rows">
        {rows.map((row, index) => {
          const statusValue = status ? row.values[status.id] : undefined;
          return (
            <li
              key={row._id}
              className="db-card-row"
              data-select-row
              style={{ marginLeft: (row.ancestors?.length ?? 0) * 12 }}
            >
              {ticks && !row.contextOnly && (
                <SelectCheck
                  name={(title && displayValue(row.values[title.id])) || 'Untitled'}
                  checked={ticks.checked.has(row._id)}
                  onCheck={(range) => ticks.onCheck(index, range)}
                />
              )}
              <Button variant="ghost" className="db-card" onClick={() => open(row)}>
                {status && typeof statusValue === 'string' && statusValue !== '' && (
                  <Badge tone={optionTone(status.settings?.options?.find((o) => o.id === statusValue)?.color)}>
                    {displayValue(statusValue, status)}
                  </Badge>
                )}
                <span className="db-card-title">
                  {title ? displayValue(row.values[title.id]) || 'Untitled' : 'Untitled'}
                </span>
                {details.length > 0 && (
                  <dl className="db-card-fields">
                    {details.map((p) => {
                      const text = label(row, p);
                      if (!text) return null;
                      const pills = p.type === 'select' || p.type === 'multi_select';
                      const value = row.values[p.id];
                      return (
                        <div key={p.id} className="db-card-field">
                          <dt>{p.name}</dt>
                          <dd>
                            {p.type === 'person' && (Array.isArray(value) || typeof value === 'string') ? (
                              (Array.isArray(value) ? value : [value]).map((id) => {
                                const member = members.find((m) => m.id === id);
                                return (
                                  <span key={id} className="mr-2 inline-flex max-w-full min-w-0 items-center gap-1.5">
                                    <Avatar
                                      name={member?.name ?? 'Member'}
                                      url={member?.url}
                                      agent={member?.agent}
                                      size="sm"
                                    />
                                    <span className="truncate">{member?.name ?? 'Member'}</span>
                                  </span>
                                );
                              })
                            ) : pills && (Array.isArray(value) || typeof value === 'string') ? (
                              (Array.isArray(value) ? value : [value]).map((id) => (
                                <Badge
                                  key={id}
                                  tone={optionTone(p.settings?.options?.find((o) => o.id === id)?.color)}
                                  className="mr-1"
                                >
                                  {displayValue(id, p)}
                                </Badge>
                              ))
                            ) : (
                              <span className="truncate">{text}</span>
                            )}
                          </dd>
                        </div>
                      );
                    })}
                  </dl>
                )}
              </Button>
            </li>
          );
        })}
      </ul>
      {onNew && (
        <Button variant="ghost" size="sm" className="mt-1" onClick={onNew}>
          <Plus />
          New row
        </Button>
      )}
      <RowsFooter hasMore={hasMore} loading={loading} loadMore={loadMore} />
    </div>
  );
}
