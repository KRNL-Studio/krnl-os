import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { Cell } from './Cell';
import { gridLabels, gridTextParts } from './gridLabels';
import { type DatabaseRow, type Property, type Values } from '../../shared/databases';
import type { Coordinate } from './clipboard';

type Props = {
  cellPrefix: string;
  scroll: RefObject<HTMLDivElement | null>;
  rows: DatabaseRow[];
  properties: Property[];
  widths: number[];
  frozen: number;
  offset: number;
  indexes: number[];
  visibleColumns: number[];
  end: Coordinate;
  range: { top: number; bottom: number; left: number; right: number };
  members: { id: string; name: string }[];
  editable: boolean;
  edit: (row: DatabaseRow, values: Values) => void;
  open: (row: DatabaseRow) => void;
  select: (next: Coordinate, extend: boolean) => void;
  upload?: (row: DatabaseRow, property: Property, files: File[]) => void;
};
export function CanvasRows(props: Props) {
  const { scroll, rows, properties, widths, frozen, range, end, offset, members } = props;
  const canvas = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0, header: 38 });
  const starts = useMemo(() => widths.map((_, i) => widths.slice(0, i).reduce((a, b) => a + b, 0)), [widths]);
  const totalWidth = widths.reduce((a, b) => a + b, 0);
  const labels = useMemo(() => gridLabels(members), [members]);
  useEffect(() => {
    const el = scroll.current;
    if (!el) return;
    const resize = () => {
      const header = el.querySelector<HTMLElement>('.db-grid-header')?.clientHeight ?? 38;
      const footer = el.querySelector<HTMLElement>('.db-grid-totals')?.clientHeight ?? 44;
      setSize({ width: el.clientWidth, height: Math.max(44, el.clientHeight - header - footer), header });
    };
    const observer = new ResizeObserver(resize);
    observer.observe(el);
    return () => observer.disconnect();
  }, [scroll]);
  useLayoutEffect(() => {
    const el = scroll.current;
    const surface = canvas.current;
    if (!el || !surface) return;
    const context = surface.getContext('2d')!;
    const ratio = window.devicePixelRatio || 1;
    surface.width = Math.round(size.width * ratio);
    surface.height = Math.round(size.height * ratio);
    const truncated = new Map<string, string>();
    const rich = new Map<string, ReturnType<typeof gridTextParts>>();
    let disposed = false;
    const paint = () => {
      if (!size.width) return;
      const css = getComputedStyle(surface);
      const background = css.backgroundColor;
      const foreground = css.color;
      const border = getComputedStyle(el).borderTopColor;
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      context.clearRect(0, 0, size.width, size.height);
      context.fillStyle = background;
      context.fillRect(0, 0, size.width, size.height);
      context.font = `13px ${css.fontFamily}`;
      context.textBaseline = 'middle';
      const first = Math.max(0, Math.floor(el.scrollTop / 44));
      const last = Math.min(rows.length, Math.ceil((el.scrollTop + size.height) / 44));
      const pinned = widths.slice(0, frozen).reduce((a, b) => a + b, 0);
      const draw = (i: number, fixed: boolean) => {
        const x = starts[i] - (fixed ? 0 : el.scrollLeft);
        const width = widths[i];
        if (x + width <= (fixed ? 0 : pinned) || x >= size.width) return;
        const p = properties[i];
        for (let r = first; r < last; r++) {
          const row = rows[r];
          const y = r * 44 - el.scrollTop;
          const selected = r >= range.top && r <= range.bottom && i >= range.left && i <= range.right;
          context.save();
          context.beginPath();
          context.rect(
            Math.max(x, fixed ? 0 : pinned),
            y,
            Math.max(0, x + width - Math.max(x, fixed ? 0 : pinned)),
            44,
          );
          context.clip();
          context.fillStyle = background;
          context.fillRect(x, y, width, 44);
          if (selected) {
            context.fillStyle = 'rgba(80,110,180,.09)';
            context.fillRect(x, y, width, 44);
          }
          context.strokeStyle = border;
          context.lineWidth = 1;
          context.strokeRect(x + 0.5, y + 0.5, width, 44);
          context.fillStyle = foreground;
          if (p.type === 'checkbox') {
            context.strokeRect(x + 12, y + 15, 14, 14);
            if (row.values[p.id] === true) context.fillText('✓', x + 13, y + 22);
          } else {
            const full = labels(row, p);
            const key = `${i}:${width}:${full}`;
            let text = truncated.get(key);
            if (text === undefined) {
              text = full;
              if (context.measureText(text).width > width - (p.type === 'title' ? 42 : 24)) {
                let lo = 0,
                  hi = text.length;
                while (lo < hi) {
                  const middle = Math.ceil((lo + hi) / 2);
                  if (context.measureText(text.slice(0, middle) + '…').width <= width - (p.type === 'title' ? 42 : 24))
                    lo = middle;
                  else hi = middle - 1;
                }
                text = text.slice(0, lo) + '…';
              }
              if (truncated.size > 4000) truncated.clear();
              truncated.set(key, text);
            }
            const option = p.settings?.options?.find((o) => o.id === row.values[p.id]);
            if (option) {
              context.fillStyle = option.color;
              context.globalAlpha = 0.16;
              context.beginPath();
              context.roundRect(x + 6, y + 9, Math.min(width - 12, context.measureText(text).width + 14), 26, 4);
              context.fill();
              context.globalAlpha = 1;
              context.fillStyle = foreground;
            }
            const values = row.values[p.id];
            if (p.type === 'multi_select' && Array.isArray(values)) {
              let at = x + 6;
              for (const id of values) {
                const option = p.settings?.options?.find((o) => o.id === id);
                const label = option?.name ?? id;
                const chip = context.measureText(label).width + 14;
                if (at + chip > x + width - 4) break;
                context.fillStyle = option?.color ?? foreground;
                context.globalAlpha = 0.16;
                context.beginPath();
                context.roundRect(at, y + 9, chip, 26, 4);
                context.fill();
                context.globalAlpha = 1;
                context.fillStyle = foreground;
                context.fillText(label, at + 7, y + 22);
                at += chip + 4;
              }
            } else if (p.type === 'text' && typeof values === 'string' && /[*_`[<]/.test(values)) {
              let parts = rich.get(values);
              if (!parts) {
                parts = gridTextParts(values, members);
                if (rich.size > 4000) rich.clear();
                rich.set(values, parts);
              }
              let at = x + 10;
              for (const part of parts) {
                context.font = `${part.style === 'bold' ? '600 ' : part.style === 'italic' ? 'italic ' : ''}13px ${part.style === 'code' ? 'monospace' : css.fontFamily}`;
                context.fillStyle = ['link', 'mention'].includes(part.style) ? '#5277b0' : foreground;
                const remaining = x + width - 12 - at;
                if (remaining <= 0) break;
                let value = part.text;
                while (value && context.measureText(value).width > remaining) value = value.slice(0, -1);
                if (value !== part.text) value = value.slice(0, -1) + '…';
                context.fillText(value, at, y + 22);
                at += context.measureText(value).width;
                if (value !== part.text) break;
              }
              context.font = `13px ${css.fontFamily}`;
            } else {
              if (['url', 'email', 'phone'].includes(p.type)) context.fillStyle = '#5277b0';
              context.fillText(text, x + 10, y + 22);
            }
            if (p.type === 'title') context.fillText('↗', x + width - 26, y + 22);
          }
          context.restore();
        }
      };
      for (let i = frozen; i < properties.length; i++) draw(i, false);
      for (let i = 0; i < Math.min(frozen, properties.length); i++) draw(i, true);
      surface.dataset.firstRow = String(offset + first);
      surface.dataset.lastRow = String(offset + last);
      surface.dataset.visibleRows = String(last - first);
      surface.dataset.paintTop = String(el.scrollTop);
    };
    paint();
    el.addEventListener('scroll', paint, { passive: true });
    const theme = new MutationObserver(paint);
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    void document.fonts.ready.then(() => {
      if (!disposed) paint();
    });
    return () => {
      disposed = true;
      el.removeEventListener('scroll', paint);
      theme.disconnect();
    };
  }, [scroll, size, rows, properties, widths, starts, frozen, range, labels, offset, members]);
  const hit = (event: React.PointerEvent | React.MouseEvent): Coordinate | null => {
    const el = scroll.current!;
    const rect = canvas.current!.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const pinned = widths.slice(0, frozen).reduce((a, b) => a + b, 0);
    const logicalX = x < pinned ? x : x + el.scrollLeft;
    const column = starts.findIndex((start, i) => logicalX >= start && logicalX < start + widths[i]);
    const row = Math.floor((event.clientY - rect.top + el.scrollTop) / 44);
    return column >= 0 && row >= 0 && row < rows.length ? { row, column } : null;
  };
  const active = rows[end.row];
  const property = properties[end.column];
  return (
    <div style={{ height: Math.max(rows.length * 44, size.height), width: totalWidth, position: 'relative' }}>
      <canvas
        ref={canvas}
        className="db-grid-canvas"
        aria-hidden="true"
        style={{
          width: size.width,
          height: size.height,
          position: 'sticky',
          top: size.header,
          left: 0,
          display: 'block',
        }}
        onPointerDown={(event) => {
          const next = hit(event);
          if (!next) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          scroll.current?.focus({ preventScroll: true });
          props.select(next, event.shiftKey);
          const p = properties[next.column];
          const rect = canvas.current!.getBoundingClientRect();
          const x = starts[next.column] - (next.column < frozen ? 0 : scroll.current!.scrollLeft);
          if (p.type === 'title' && event.clientX - rect.left > x + widths[next.column] - 32)
            props.open(rows[next.row]);
          else if (p.type === 'checkbox' && props.editable && !event.shiftKey)
            props.edit(rows[next.row], { [p.id]: rows[next.row].values[p.id] !== true });
        }}
        onPointerMove={(event) => {
          if (event.buttons === 1) {
            const next = hit(event);
            if (next) props.select(next, true);
          }
        }}
        onDoubleClick={(event) => {
          const next = hit(event);
          if (!next) return;
          if (properties[next.column].type === 'title') props.open(rows[next.row]);
          else
            scroll.current
              ?.querySelector<HTMLElement>(
                `[data-cell="${next.row}:${next.column}"] .db-cell-edit, [data-cell="${next.row}:${next.column}"] button[aria-label]`,
              )
              ?.click();
        }}
      />
      <div className="sr-only">
        {props.indexes.map((r) => (
          <div className="db-grid-row" role="row" aria-rowindex={offset + r + 2} key={rows[r]._id}>
            {props.visibleColumns.map((i) => (
              <span
                id={`${props.cellPrefix}-${rows[r]._id}-${properties[i].id}`}
                role="gridcell"
                aria-colindex={i + 1}
                aria-selected={r >= range.top && r <= range.bottom && i >= range.left && i <= range.right}
                key={properties[i].id}
              >
                {labels(rows[r], properties[i])}
              </span>
            ))}
          </div>
        ))}
      </div>
      {active && property && (
        <div style={{ position: 'absolute', top: end.row * 44, width: totalWidth, height: 44, pointerEvents: 'none' }}>
          <div
            className="db-grid-cell db-selected"
            data-cell={`${end.row}:${end.column}`}
            onPointerDown={(event) => {
              if ((event.target as HTMLElement).closest('input, textarea, select, button, a')) return;
              canvas.current?.setPointerCapture(event.pointerId);
              scroll.current?.focus({ preventScroll: true });
              props.select({ ...end }, event.shiftKey);
            }}
            style={{
              width: widths[end.column],
              left: starts[end.column],
              marginLeft: end.column < frozen ? starts[end.column] : undefined,
              position: end.column < frozen ? 'sticky' : 'absolute',
              pointerEvents: 'auto',
              zIndex: 4,
            }}
          >
            <Cell
              key={`${active._id}:${property.id}`}
              property={property}
              value={active.values[property.id]}
              editable={props.editable}
              members={members}
              commit={(value) => props.edit(active, { [property.id]: value })}
              open={() => props.open(active)}
              upload={props.upload ? (files) => props.upload!(active, property, files) : undefined}
            />
          </div>
        </div>
      )}
    </div>
  );
}
