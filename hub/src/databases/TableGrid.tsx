import { presentValue } from './presentation';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { getCoreRowModel, useReactTable } from '@tanstack/react-table';
import { toast } from 'sonner';
import { CanvasRows } from './CanvasRows';
import { nestedRows } from '../../shared/databaseHierarchy';
import { useMutation } from 'convex/react';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { bounds, copyRange, pasteRange, type Coordinate } from './clipboard';
import {
  displayValue,
  automatic,
  type DatabaseRow,
  type Property,
  type Values,
  type ViewConfig,
  type ViewResult,
} from '../../shared/databases';

type Props = {
  databaseId?: Id<'databases'>;
  rows: DatabaseRow[];
  offset: number;
  properties: Property[];
  config: ViewConfig;
  metadata: ViewResult;
  editable: boolean;
  members: { id: string; name: string }[];
  loading: boolean;
  hasMore: boolean;
  loadMore: () => void;
  edit: (row: DatabaseRow, values: Values) => void;
  paste: (rows: DatabaseRow[], start: number, values: Values[], excludedGroups: Set<string>) => void;
  open: (row: DatabaseRow) => void;
  configure: (config: ViewConfig) => void;
  upload?: (row: DatabaseRow, property: Property, files: File[]) => void;
};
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
  edit,
  paste,
  open,
  configure,
  upload,
}: Props) {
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
  const [anchor, setAnchor] = useState<Coordinate>({ row: 0, column: 0 });
  const [end, setEnd] = useState<Coordinate>(anchor);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [resizeWidths, setResizeWidths] = useState<Record<string, number>>({});
  const previousOffset = useRef(offset);
  useLayoutEffect(() => {
    if (scroll.current) scroll.current.scrollTop -= (offset - previousOffset.current) * 44;
    previousOffset.current = offset;
  }, [offset]);
  const rows = useMemo(
    () =>
      config.groupBy
        ? nestedRows(inputRows, collapsedItems).filter(
            (r) => r.contextOnly || !collapsed.has(JSON.stringify(r.values[config.groupBy!] ?? null)),
          )
        : nestedRows(inputRows, collapsedItems),
    [inputRows, config.groupBy, collapsed, collapsedItems],
  );
  const columns = useMemo(
    () =>
      properties.map((p) => ({
        id: p.id,
        accessorFn: (r: DatabaseRow) => r.values[p.id],
        size: resizeWidths[p.id] ?? config.widths?.[p.id] ?? (p.type === 'title' ? 240 : 180),
      })),
    [properties, config.widths, resizeWidths],
  );
  // Atlas does not enable React Compiler; TanStack manages its own table state.
  // eslint-disable-next-line react-hooks/incompatible-library
  const table = useReactTable({ data: rows, columns, getCoreRowModel: getCoreRowModel() });
  const allColumns = table.getAllColumns();
  const rowModel = table.getRowModel().rows;
  const virtualRows = useVirtualizer({
    count: rowModel.length,
    getScrollElement: () => scroll.current,
    estimateSize: () => 44,
    overscan: 2,
    useFlushSync: false,
  });
  const virtualColumns = useVirtualizer({
    horizontal: true,
    count: allColumns.length,
    getScrollElement: () => scroll.current,
    estimateSize: (i) => columns[i].size,
    overscan: 2,
    useFlushSync: false,
  });
  const range = useMemo(() => bounds(anchor, end), [anchor, end]);
  const gridWidths = useMemo(() => columns.map((c) => c.size), [columns]);
  const rowItems = virtualRows.getVirtualItems();
  const last = rowItems[rowItems.length - 1]?.index ?? 0;
  useEffect(() => {
    if (hasMore && !loading && last >= rows.length - 40) loadMore();
  }, [hasMore, loading, last, rows.length, loadMore]);
  const frozen = config.frozen ?? 1;
  const visibleColumns = [
    ...new Set([
      ...Array.from({ length: Math.min(frozen, allColumns.length) }, (_, i) => i),
      ...virtualColumns.getVirtualItems().map((v) => v.index),
    ]),
  ].sort((a, b) => a - b);
  const startOf = (index: number) => columns.slice(0, index).reduce((sum, c) => sum + c.size, 0);
  const focus = (next: Coordinate, extend = false) => {
    next.row = Math.max(0, Math.min(rows.length - 1, next.row));
    next.column = Math.max(0, Math.min(properties.length - 1, next.column));
    if (!extend) setAnchor(next);
    setEnd(next);
    virtualRows.scrollToIndex(next.row);
    virtualColumns.scrollToIndex(next.column);
  };
  const group = config.groupBy && properties.find((p) => p.id === config.groupBy);
  const styles = (index: number) => ({
    width: columns[index].size,
    left: startOf(index),
    ...(index < frozen ? { position: 'sticky' as const, zIndex: 3 } : { position: 'absolute' as const }),
  });
  return (
    <div>
      {group && (
        <div className="mb-2 flex flex-wrap gap-2">
          {metadata.groups.map((g) => {
            const key = JSON.stringify(g.value);
            return (
              <button
                key={key}
                className="rounded border px-2 py-1 text-xs"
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
                {collapsed.has(key) ? '▸' : '▾'} {displayValue(g.value, group) || 'Empty'}{' '}
                <span className="text-muted-foreground">{g.count}</span>
              </button>
            );
          })}
        </div>
      )}
      <div
        ref={scroll}
        className="db-grid"
        role="treegrid"
        aria-label="Database table"
        aria-rowcount={inputRows.some((r) => r.contextOnly) ? -1 : metadata.total + 1}
        aria-colcount={properties.length}
        aria-activedescendant={
          rows[end.row] && rowItems.some((v) => v.index === end.row)
            ? `${cellPrefix}-${rows[end.row]._id}-${properties[end.column]?.id}`
            : undefined
        }
        tabIndex={0}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return;
          const current = rows[end.row];
          if (properties[end.column]?.type === 'title' && current) {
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
            properties[end.column]?.type === 'title' &&
            rows[end.row] &&
            !rows[end.row].parentId &&
            Date.now() - rows[end.row]._creationTime < 60000 &&
            rows[end.row - 1]
          ) {
            event.preventDefault();
            void setParent({
              databaseId,
              rowId: rows[end.row]._id as Id<'databaseRows'>,
              parentId: rows[end.row - 1]._id as Id<'databaseRows'>,
            }).catch((e) => toast.error((e as Error).message));
            return;
          }
          const next = { ...end };
          if (event.key === 'ArrowDown') next.row++;
          else if (event.key === 'ArrowUp') next.row--;
          else if (event.key === 'ArrowLeft') next.column--;
          else if (event.key === 'ArrowRight' || event.key === 'Tab') {
            next.column += event.shiftKey && event.key === 'Tab' ? -1 : 1;
            if (event.key === 'Tab' && next.column >= properties.length) {
              next.column = 0;
              next.row++;
            } else if (event.key === 'Tab' && next.column < 0) {
              next.column = properties.length - 1;
              next.row--;
            }
          } else if (event.key === 'Home') next.column = 0;
          else if (event.key === 'End') next.column = properties.length - 1;
          else if (event.key === 'Enter' && rows[end.row]) {
            event.preventDefault();
            if (properties[end.column].type === 'relation' && !event.ctrlKey && !event.metaKey) {
              const cell = scroll.current?.querySelector<HTMLElement>(`[data-cell="${end.row}:${end.column}"]`);
              const picker = cell?.querySelector<HTMLElement>('button[aria-label]');
              if (picker) picker.click();
              else cell?.querySelector<HTMLElement>('a')?.focus();
            } else if (!editable || automatic(properties[end.column].type) || event.ctrlKey || event.metaKey)
              open(rows[end.row]);
            else
              scroll.current
                ?.querySelector<HTMLElement>(
                  `[data-cell="${end.row}:${end.column}"] .db-cell-edit, [data-cell="${end.row}:${end.column}"] button[aria-label^="Edit "], [data-cell="${end.row}:${end.column}"] input[type="checkbox"]`,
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
          event.clipboardData.setData('text/plain', copyRange(rows, properties, anchor, end, members));
        }}
        onPaste={(event) => {
          if (!editable || event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement)
            return;
          event.preventDefault();
          try {
            paste(
              rows,
              range.top,
              pasteRange(event.clipboardData.getData('text/plain'), properties, range.left, members),
              collapsed,
            );
          } catch (e) {
            toast.error((e as Error).message);
          }
        }}
      >
        <div className="db-grid-header" role="row" style={{ width: virtualColumns.getTotalSize() }}>
          {visibleColumns.map((i) => (
            <div
              role="columnheader"
              data-header={properties[i].id}
              className="db-column-header"
              key={properties[i].id}
              style={styles(i)}
              draggable={editable}
              onDragStart={(e) => e.dataTransfer.setData('text/atlas-property', properties[i].id)}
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
              <span className="truncate">{properties[i].name}</span>
              {editable && (
                <button
                  className="db-resize"
                  aria-label={`Resize ${properties[i].name}`}
                  onPointerDown={(e) => {
                    e.preventDefault();
                    const x = e.clientX;
                    const width = columns[i].size;
                    const move = (e: PointerEvent) => {
                      const next = Math.max(60, Math.min(1000, width + e.clientX - x));
                      setResizeWidths((current) => ({ ...current, [properties[i].id]: next }));
                    };
                    const up = (e: PointerEvent) => {
                      document.removeEventListener('pointermove', move);
                      document.removeEventListener('pointerup', up);
                      configure({
                        ...config,
                        widths: {
                          ...config.widths,
                          [properties[i].id]: Math.max(60, Math.min(1000, width + e.clientX - x)),
                        },
                      });
                    };
                    document.addEventListener('pointermove', move);
                    document.addEventListener('pointerup', up, { once: true });
                  }}
                />
              )}
            </div>
          ))}
        </div>
        <CanvasRows
          databaseId={databaseId}
          cellPrefix={cellPrefix}
          scroll={scroll}
          rows={rows}
          properties={properties}
          widths={gridWidths}
          frozen={frozen}
          offset={offset}
          indexes={rowItems.map((v) => v.index)}
          visibleColumns={visibleColumns}
          end={end}
          range={range}
          members={members}
          editable={editable}
          edit={edit}
          open={open}
          upload={upload}
          collapsedItems={collapsedItems}
          toggleItem={toggleItem}
          select={(next, extend) => {
            if (!extend) setAnchor(next);
            setEnd(next);
          }}
        />
        <div className="db-grid-totals" role="row" style={{ width: virtualColumns.getTotalSize() }}>
          {visibleColumns.map((i) => (
            <div className="db-grid-cell" role="gridcell" key={properties[i].id} style={styles(i)}>
              {config.totals?.[properties[i].id]
                ? `${config.totals[properties[i].id]}: ${metadata.aggregates[properties[i].id] == null ? '—' : config.totals[properties[i].id] === 'count' ? metadata.aggregates[properties[i].id]!.toLocaleString('en-IN') : presentValue(metadata.aggregates[properties[i].id], properties[i])}`
                : i === 0
                  ? `${metadata.total.toLocaleString('en-IN')} rows`
                  : ''}
            </div>
          ))}
        </div>
      </div>
      {hasMore && (
        <button className="mt-3 text-base text-muted-foreground" disabled={loading} onClick={loadMore}>
          {loading ? 'Loading rows…' : 'Load more rows'}
        </button>
      )}
    </div>
  );
}
