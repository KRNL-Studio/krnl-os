import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { getCoreRowModel, useReactTable } from '@tanstack/react-table';
import { toast } from 'sonner';
import { Cell } from './Cell';
import { bounds, copyRange, pasteRange, type Coordinate } from './clipboard';
import {
  displayValue,
  type CellValue,
  type DatabaseRow,
  type Property,
  type Values,
  type ViewConfig,
  type ViewResult,
} from '../../shared/databases';

type Props = {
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
  const scroll = useRef<HTMLDivElement>(null);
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
        ? inputRows.filter((r) => !collapsed.has(JSON.stringify(r.values[config.groupBy!] ?? null)))
        : inputRows,
    [inputRows, config.groupBy, collapsed],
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
    overscan: 12,
  });
  const virtualColumns = useVirtualizer({
    horizontal: true,
    count: allColumns.length,
    getScrollElement: () => scroll.current,
    estimateSize: (i) => columns[i].size,
    overscan: 2,
  });
  const range = bounds(anchor, end);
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
        role="grid"
        aria-label="Database table"
        aria-rowcount={metadata.total + 1}
        aria-colcount={properties.length}
        tabIndex={0}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return;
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
            if (!editable || event.ctrlKey || event.metaKey) open(rows[end.row]);
            else
              scroll.current
                ?.querySelector<HTMLElement>(
                  `[data-cell="${end.row}:${end.column}"] .db-cell-edit, [data-cell="${end.row}:${end.column}"] button[aria-label], [data-cell="${end.row}:${end.column}"] input[type="checkbox"]`,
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
        <div style={{ height: virtualRows.getTotalSize(), width: virtualColumns.getTotalSize(), position: 'relative' }}>
          {rowItems.map((v) => {
            const row = rows[v.index];
            const groupKey = JSON.stringify(row.values[config.groupBy ?? ''] ?? null);
            const hidden = group && collapsed.has(groupKey);
            return (
              <div
                className="db-grid-row"
                role="row"
                aria-rowindex={offset + v.index + 2}
                key={row._id}
                style={{ position: 'absolute', top: v.start, width: '100%', height: v.size, opacity: hidden ? 0.3 : 1 }}
              >
                {visibleColumns.map((i) => (
                  <div
                    className={`db-grid-cell ${v.index >= range.top && v.index <= range.bottom && i >= range.left && i <= range.right ? 'db-selected' : ''}`}
                    role="gridcell"
                    aria-colindex={i + 1}
                    aria-selected={
                      v.index >= range.top && v.index <= range.bottom && i >= range.left && i <= range.right
                    }
                    key={properties[i].id}
                    data-cell={`${v.index}:${i}`}
                    style={styles(i)}
                    onPointerDown={(event) => {
                      if (!(event.target instanceof HTMLInputElement) && !(event.target instanceof HTMLSelectElement)) {
                        scroll.current?.focus({ preventScroll: true });
                        const next = { row: v.index, column: i };
                        if (!event.shiftKey) setAnchor(next);
                        setEnd(next);
                      }
                    }}
                    onPointerEnter={(event) => {
                      if (event.buttons === 1) setEnd({ row: v.index, column: i });
                    }}
                  >
                    <Cell
                      property={properties[i]}
                      value={row.values[properties[i].id]}
                      editable={editable && !hidden}
                      members={members}
                      commit={(value: CellValue) => edit(row, { [properties[i].id]: value })}
                      open={() => open(row)}
                      upload={upload ? (files) => upload(row, properties[i], files) : undefined}
                    />
                  </div>
                ))}
              </div>
            );
          })}
        </div>
        <div className="db-grid-totals" role="row" style={{ width: virtualColumns.getTotalSize() }}>
          {visibleColumns.map((i) => (
            <div className="db-grid-cell" role="gridcell" key={properties[i].id} style={styles(i)}>
              {config.totals?.[properties[i].id]
                ? `${config.totals[properties[i].id]}: ${metadata.aggregates[properties[i].id]?.toLocaleString('en-IN') ?? '—'}`
                : i === 0
                  ? `${metadata.total.toLocaleString('en-IN')} rows`
                  : ''}
            </div>
          ))}
        </div>
      </div>
      {hasMore && (
        <button className="mt-3 text-sm text-muted-foreground" disabled={loading} onClick={loadMore}>
          {loading ? 'Loading rows…' : 'Load more rows'}
        </button>
      )}
    </div>
  );
}
