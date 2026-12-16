import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { Cell } from './Cell';
import { Link, useNavigate } from 'react-router';
import { gridLabels, gridRelationChips, gridTextParts } from './gridLabels';
import { optionSwatch, TONE_TOKENS, type CellMember, type OptionTone } from './presentation';
import { hueOf } from '@/lib/identity';
import { type DatabaseRow, type Property, type Values } from '../../shared/databases';
import type { Coordinate } from './clipboard';
import type { Id } from '../../convex/_generated/dataModel';
import { SubitemToggle, RowMenu } from './Subitems';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  CHECK_GUTTER,
  CHECK_SIZE,
  PILL_HEIGHT,
  TITLE_LINE_HEIGHT,
  TITLE_RESERVED,
  TREE_CONTROL_WIDTH,
  TREE_INDENT,
  canvasHeight,
  rowAt,
  rowBand,
  titleControls,
  titleHit,
  titleIndent,
  type RowLayout,
} from './rowLayout';

type Props = {
  databaseId?: Id<'databases'>;
  collapsedItems: ReadonlySet<string>;
  toggleItem: (id: string) => void;
  cellPrefix: string;
  scroll: RefObject<HTMLDivElement | null>;
  rows: DatabaseRow[];
  /** Row tops and heights, and each title's lines, from the same pass that sized the virtual list. */
  layout: RowLayout;
  properties: Property[];
  widths: number[];
  /**
   * Space after the last column, as the header row has it: the add-property button and the table's right padding.
   * The rows are as wide, so at the far right the sticky canvas still lines up with the header.
   */
  trailing?: number;
  frozen: number;
  offset: number;
  indexes: number[];
  visibleColumns: number[];
  end: Coordinate;
  range: { top: number; bottom: number; left: number; right: number };
  members: CellMember[];
  editable: boolean;
  newRowId?: string;
  onLeaveNewRow?: () => void;
  edit: (row: DatabaseRow, values: Values) => void;
  open: (row: DatabaseRow) => void;
  select: (next: Coordinate, extend: boolean) => void;
  upload?: (row: DatabaseRow, property: Property, files: File[]) => void;
  /** Rows ticked for a bulk action, by id. */
  checked: ReadonlySet<string>;
  toggleCheck: (index: number, range: boolean) => void;
  /** False until the grid is clicked or focused, so a fresh table shows no active cell. */
  engaged: boolean;
  /** Some row has sub-items, so title cells keep room for the expand control. */
  tree: boolean;
};
/** Longest prefix of `text` that fits `max` pixels, with an ellipsis. Binary search: each step measures once. */
function fitText(context: CanvasRenderingContext2D, text: string, max: number) {
  if (context.measureText(text).width <= max) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const middle = Math.ceil((lo + hi) / 2);
    if (context.measureText(text.slice(0, middle) + '…').width <= max) lo = middle;
    else hi = middle - 1;
  }
  return text.slice(0, lo) + '…';
}

/** Where a cell's value starts and ends: the cell's own padding, as `.db-grid-cell` pads the cell above it. */
const CELL_PADDING = 10;
/** People in a cell: an 18 pixel avatar, 6 pixels, the name, and 12 pixels before the next one (Cell.tsx). */
const AVATAR_SIZE = 18;

type Tone = { fill: string; text: string; dot: boolean };

/**
 * A select, status or multi-select option, as Badge draws it: 20 pixels tall, 12 pixel medium text in the tone's
 * colour on its fill, led by a dot unless the tone is neutral. Returns the width it took.
 */
function drawPill(
  context: CanvasRenderingContext2D,
  x: number,
  cy: number,
  label: string,
  tone: Tone,
  { alpha = 1, max, font }: { alpha?: number; max: number; font: string },
) {
  context.save();
  context.font = font;
  const lead = tone.dot ? 12 : 0;
  const shown = fitText(context, label, Math.max(0, max - 16 - lead));
  const width = Math.min(max, context.measureText(shown).width + 16 + lead);
  context.globalAlpha = alpha;
  context.beginPath();
  context.roundRect(x, cy - PILL_HEIGHT / 2, width, PILL_HEIGHT, PILL_HEIGHT / 2);
  context.fillStyle = tone.fill;
  context.fill();
  context.fillStyle = tone.text;
  if (tone.dot) {
    context.beginPath();
    context.arc(x + 11, cy, 3, 0, Math.PI * 2);
    context.fill();
  }
  context.fillText(shown, x + 8 + lead, cy);
  context.restore();
  return width;
}

/** A person's initials, as Avatar.tsx takes them. */
const initials = (name: string) =>
  name
    .split(/[\s@._-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0].toUpperCase())
    .join('');

/** Pictures for avatars, loaded once for every grid. */
const pictures = new Map<string, HTMLImageElement>();

/**
 * A person as Avatar.tsx draws them at 18 pixels: their picture, or their initials on their identity tint
 * (`.id-tint` in index.css). People are round; agents are rounded squares with mono initials.
 */
function drawAvatar(
  context: CanvasRenderingContext2D,
  x: number,
  cy: number,
  member: { name: string; url?: string; agent?: boolean },
  identity: { idL: string; idC: string; textL: string; tintL: string; tintC: string; sans: string; mono: string },
  loaded: () => void,
) {
  const size = AVATAR_SIZE;
  const y = cy - size / 2;
  const shape = (inset: number) => {
    context.beginPath();
    if (member.agent) context.roundRect(x + inset, y + inset, size - inset * 2, size - inset * 2, size * 0.3 - inset);
    else context.arc(x + size / 2, cy, size / 2 - inset, 0, Math.PI * 2);
  };
  context.save();
  let picture: HTMLImageElement | undefined;
  if (member.url && !member.agent) {
    picture = pictures.get(member.url);
    if (!picture) {
      picture = new Image();
      picture.src = member.url;
      pictures.set(member.url, picture);
    }
    if (!picture.complete) picture.addEventListener('load', loaded, { once: true });
  }
  shape(0);
  if (picture?.complete && picture.naturalWidth) {
    context.clip();
    context.drawImage(picture, x, y, size, size);
  } else {
    const h = hueOf(member.name);
    context.fillStyle = `oklch(${identity.tintL} ${identity.tintC} ${h})`;
    context.fill();
    shape(0.5);
    context.strokeStyle = `oklch(${identity.idL} ${identity.idC} ${h} / 0.3)`;
    context.lineWidth = 1;
    context.stroke();
    context.fillStyle = `oklch(${identity.textL} ${identity.idC} ${h})`;
    context.font = member.agent ? `500 10px ${identity.mono}` : `600 10px ${identity.sans}`;
    context.textAlign = 'center';
    context.fillText(initials(member.name), x + size / 2, cy);
  }
  context.restore();
}

/** Lucide's ChevronRight or ChevronDown at 14 pixels, centred on (cx, cy), as the DOM draws a fold. */
function drawChevron(context: CanvasRenderingContext2D, cx: number, cy: number, open: boolean, color: string) {
  const points = open
    ? [
        [-3.5, -1.75],
        [0, 1.75],
        [3.5, -1.75],
      ]
    : [
        [-1.75, -3.5],
        [1.75, 0],
        [-1.75, 3.5],
      ];
  context.save();
  context.strokeStyle = color;
  context.lineWidth = 1.25;
  context.lineCap = 'round';
  context.lineJoin = 'round';
  context.beginPath();
  points.forEach(([dx, dy], index) => (index ? context.lineTo(cx + dx, cy + dy) : context.moveTo(cx + dx, cy + dy)));
  context.stroke();
  context.restore();
}

/** A checkbox: a rounded box, filled with ink and ticked in the page colour when on, so the tick shows in both themes. */
function drawCheck(
  context: CanvasRenderingContext2D,
  x: number,
  cy: number,
  on: boolean,
  { border, primary, tick, alpha = 1 }: { border: string; primary: string; tick: string; alpha?: number },
) {
  const y = cy - CHECK_SIZE / 2;
  context.save();
  context.globalAlpha = alpha;
  context.beginPath();
  context.roundRect(x + 0.5, y + 0.5, CHECK_SIZE - 1, CHECK_SIZE - 1, 4);
  if (on) {
    context.fillStyle = primary;
    context.fill();
    context.strokeStyle = tick;
    context.lineWidth = 2;
    context.lineCap = 'round';
    context.lineJoin = 'round';
    context.beginPath();
    context.moveTo(x + 4.5, cy);
    context.lineTo(x + 7, cy + 2.5);
    context.lineTo(x + 11.5, cy - 2.5);
    context.stroke();
  } else {
    context.strokeStyle = border;
    context.lineWidth = 1;
    context.stroke();
  }
  context.restore();
}

export function CanvasRows(props: Props) {
  const { scroll, rows, properties, widths, frozen, range, end, offset, members, layout } = props;
  const { tops, heights, lines } = layout;
  const canvas = useRef<HTMLCanvasElement>(null);
  const activeElement = useRef<HTMLDivElement>(null);
  const hovered = useRef<Coordinate | null>(null);
  const repaint = useRef<(() => void) | null>(null);
  const [size, setSize] = useState({ width: 0, viewport: 0, header: 32, footer: 0 });
  const height = canvasHeight(size.viewport, size.header, size.footer, layout.total);
  const starts = useMemo(() => widths.map((_, i) => widths.slice(0, i).reduce((a, b) => a + b, 0)), [widths]);
  const totalWidth = widths.reduce((a, b) => a + b, 0);
  const labels = useMemo(() => gridLabels(members), [members]);
  const byId = useMemo(() => new Map(members.map((m) => [m.id, m])), [members]);
  // A picture that finishes loading paints the grid again (drawAvatar). One function, so it is added once.
  const pictureLoaded = useCallback(() => repaint.current?.(), []);
  const navigate = useNavigate();
  // The scroller's size, its sticky header and its totals row (none when the view has no totals). The totals
  // row comes and goes with the view's settings while the scroller keeps its size, so its arrival is watched too.
  useEffect(() => {
    const el = scroll.current;
    if (!el) return;
    const measure = () => {
      const next = {
        width: el.clientWidth,
        viewport: el.clientHeight,
        header: el.querySelector<HTMLElement>(':scope > .db-grid-header')?.offsetHeight ?? 32,
        footer: el.querySelector<HTMLElement>(':scope > .db-grid-totals')?.offsetHeight ?? 0,
      };
      setSize((old) =>
        old.width === next.width &&
        old.viewport === next.viewport &&
        old.header === next.header &&
        old.footer === next.footer
          ? old
          : next,
      );
    };
    const sizes = new ResizeObserver(measure);
    const watch = () => {
      sizes.disconnect();
      sizes.observe(el);
      for (const part of el.querySelectorAll<HTMLElement>(':scope > .db-grid-header, :scope > .db-grid-totals'))
        sizes.observe(part);
    };
    const children = new MutationObserver(() => {
      watch();
      measure();
    });
    children.observe(el, { childList: true });
    watch();
    return () => {
      sizes.disconnect();
      children.disconnect();
    };
  }, [scroll]);
  useLayoutEffect(() => {
    const el = scroll.current;
    const surface = canvas.current;
    if (!el || !surface) return;
    const context = surface.getContext('2d')!;
    const ratio = window.devicePixelRatio || 1;
    surface.width = Math.round(size.width * ratio);
    surface.height = Math.round(height * ratio);
    const truncated = new Map<string, string>();
    const rich = new Map<string, ReturnType<typeof gridTextParts>>();
    let disposed = false;
    const paint = () => {
      if (!size.width) return;
      const css = getComputedStyle(surface);
      const gridCss = getComputedStyle(el);
      const background = css.backgroundColor;
      const foreground = css.color;
      const primary = gridCss.getPropertyValue('--primary').trim();
      const errorColor = gridCss.getPropertyValue('--destructive').trim() || foreground;
      const token = (name: string) => gridCss.getPropertyValue(name).trim();
      // Hairlines between rows, the hover and selection fills and the controls' edges: the list's own tokens (spec 2.3).
      const border = token('--border') || foreground;
      const borderStrong = token('--border-strong') || border;
      const fillHover = token('--fill-hover') || background;
      const fillSelected = token('--fill-selected') || background;
      const strong = token('--subtle-foreground') || border;
      const faint = token('--faint-foreground') || strong;
      const tones = new Map<OptionTone, Tone>();
      const tone = (color: string | undefined) => {
        const name = optionSwatch(color).tone;
        let found = tones.get(name);
        if (!found) {
          const [fill, text] = TONE_TOKENS[name];
          found = { fill: token(fill), text: token(text), dot: name !== 'neutral' };
          tones.set(name, found);
        }
        return found;
      };
      const textFont = `13px ${css.fontFamily}`;
      const pillFont = `500 12px ${css.fontFamily}`;
      const chipFont = `12px ${css.fontFamily}`;
      const chipFill = token('--ink-100');
      const identity = {
        idL: token('--id-l'),
        idC: token('--id-c'),
        textL: token('--idt-l'),
        tintL: token('--tint-l'),
        tintC: token('--tint-c'),
        sans: css.fontFamily,
        mono: token('--font-mono') || 'monospace',
      };
      const selecting = props.checked.size > 0;
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      context.clearRect(0, 0, size.width, height);
      context.fillStyle = background;
      context.fillRect(0, 0, size.width, height);
      context.font = textFont;
      context.textBaseline = 'middle';
      const { first, last } = rowBand(layout, el.scrollTop, height);
      const pinned = widths.slice(0, frozen).reduce((a, b) => a + b, 0);
      // The interactive cell sits above the canvas; clip it at the same frozen edge.
      if (activeElement.current)
        activeElement.current.style.clipPath =
          end.column < frozen ? '' : `inset(0 0 0 ${Math.max(0, pinned - starts[end.column] + el.scrollLeft)}px)`;
      const draw = (i: number, fixed: boolean) => {
        const x = starts[i] - (fixed ? 0 : el.scrollLeft);
        const width = widths[i];
        // The last column's row runs on under the header's add-property cell, so its fill and hairline reach the end.
        const span = i === properties.length - 1 ? width + (props.trailing ?? 0) : width;
        if (x + span <= (fixed ? 0 : pinned) || x >= size.width) return;
        const p = properties[i];
        for (let r = first; r < last; r++) {
          const row = rows[r];
          const y = tops[r] - el.scrollTop;
          const h = heights[r];
          const cy = y + h / 2;
          const selected = props.engaged && r >= range.top && r <= range.bottom && i >= range.left && i <= range.right;
          const ticked = props.checked.has(row._id);
          const error = row.computedErrors?.[p.id];
          context.save();
          context.beginPath();
          context.rect(Math.max(x, fixed ? 0 : pinned), y, Math.max(0, x + span - Math.max(x, fixed ? 0 : pinned)), h);
          context.clip();
          context.fillStyle = background;
          context.fillRect(x, y, span, h);
          if (r === hovered.current?.row && !(props.engaged && r === end.row)) {
            context.fillStyle = fillHover;
            context.fillRect(x, y, span, h);
          }
          // A ticked row is filled to its end; a selected cell only within its column.
          if (ticked || selected) {
            context.fillStyle = fillSelected;
            context.fillRect(x, y, ticked ? span : width, h);
          }
          // One hairline under each row, to the row's end; no lines between cells (spec 7, database).
          context.strokeStyle = border;
          context.lineWidth = 1;
          context.beginPath();
          context.moveTo(x, y + h - 0.5);
          context.lineTo(x + span, y + h - 0.5);
          context.stroke();
          const alpha = row.contextOnly ? 0.65 : 1;
          context.globalAlpha = alpha;
          context.fillStyle = foreground;
          if (p.type === 'relation' && !error) {
            // Linked rows are neutral chips, as RelationCell draws them; "+2 more", restricted rows and the
            // add control are muted text.
            context.font = chipFont;
            const chips = gridRelationChips(row, p, width, (text) => context.measureText(text).width, props.editable);
            for (const chip of chips) {
              if (chip.kind === 'edit' && !(props.engaged && r === end.row) && r !== hovered.current?.row) continue;
              if (chip.kind === 'link') {
                context.fillStyle = chipFill;
                context.beginPath();
                context.roundRect(x + chip.left, cy - PILL_HEIGHT / 2, chip.width, PILL_HEIGHT, 4);
                context.fill();
              }
              // Text sits where RelationCell puts it: inside a chip's padding, after the gap for
              // "restricted", and inside the trigger's 4 pixels for "+N more".
              const inset = { link: 6, restricted: 0, more: 4, edit: 6 }[chip.kind];
              context.fillStyle = chip.kind === 'link' ? primary : strong;
              context.fillText(chip.text, x + chip.left + inset, cy);
            }
            context.font = textFont;
          } else if (p.type === 'checkbox' && !error) {
            drawCheck(context, x + 10, cy, row.values[p.id] === true, {
              border: faint,
              primary,
              tick: background,
              alpha,
            });
          } else {
            const full = labels(row, p);
            const depth = row.ancestors?.length ?? 0;
            const indent = p.type === 'title' ? titleIndent(depth, props.tree) : 10;
            const available = Math.max(0, width - (p.type === 'title' ? TITLE_RESERVED : 10) - indent);
            const key = `${i}:${width}:${indent}:${full}`;
            let text = truncated.get(key);
            if (text === undefined) {
              text = full;
              if (context.measureText(text).width > available) {
                let lo = 0,
                  hi = text.length;
                while (lo < hi) {
                  const middle = Math.ceil((lo + hi) / 2);
                  if (context.measureText(text.slice(0, middle) + '…').width <= available) lo = middle;
                  else hi = middle - 1;
                }
                text = text.slice(0, lo) + '…';
              }
              if (truncated.size > 4000) truncated.clear();
              truncated.set(key, text);
            }
            const option =
              !error &&
              (p.type === 'select' || p.type === 'status') &&
              p.settings?.options?.find((o) => o.id === row.values[p.id]);
            const values = row.values[p.id];
            const people =
              !error && p.type === 'person'
                ? (Array.isArray(values) ? values : [values]).filter(
                    (id): id is string => typeof id === 'string' && !!id,
                  )
                : [];
            const limit = x + width - CELL_PADDING;
            if (option) {
              drawPill(context, x + CELL_PADDING, cy, option.name, tone(option.color), {
                alpha,
                max: width - CELL_PADDING * 2,
                font: pillFont,
              });
            } else if (!error && p.type === 'multi_select' && Array.isArray(values)) {
              // As many whole pills as fit, 4 pixels apart; a first pill too long for the cell is cut short.
              let at = x + CELL_PADDING;
              for (const id of values) {
                const option = p.settings?.options?.find((o) => o.id === id);
                const label = option?.name ?? 'Unknown option';
                const look = tone(option?.color);
                context.font = pillFont;
                const whole = context.measureText(label).width + 16 + (look.dot ? 12 : 0);
                context.font = textFont;
                if (at + whole > limit && at > x + CELL_PADDING) break;
                at += drawPill(context, at, cy, label, look, { alpha, max: limit - at, font: pillFont }) + 4;
              }
            } else if (people.length) {
              let at = x + CELL_PADDING;
              for (const id of people) {
                if (at + AVATAR_SIZE > limit) break;
                const member = byId.get(id);
                const name = member?.name ?? 'Member';
                drawAvatar(context, at, cy, { name, url: member?.url, agent: member?.agent }, identity, pictureLoaded);
                at += AVATAR_SIZE + 6;
                context.fillStyle = foreground;
                const shown = fitText(context, name, Math.max(0, limit - at));
                context.fillText(shown, at, cy);
                if (shown !== name) break;
                at += context.measureText(shown).width + 12;
              }
            } else if (!error && p.type === 'text' && typeof values === 'string' && /[*_`[<]/.test(values)) {
              let parts = rich.get(values);
              if (!parts) {
                parts = gridTextParts(values, members);
                if (rich.size > 4000) rich.clear();
                rich.set(values, parts);
              }
              let at = x + 10;
              for (const part of parts) {
                context.font = `${part.style === 'bold' ? '600 ' : part.style === 'italic' ? 'italic ' : ''}13px ${part.style === 'code' ? 'monospace' : css.fontFamily}`;
                context.fillStyle = ['link', 'mention'].includes(part.style) ? primary : foreground;
                const remaining = x + width - 12 - at;
                if (remaining <= 0) break;
                const value = fitText(context, part.text, remaining);
                context.fillText(value, at, cy);
                at += context.measureText(value).width;
                if (value !== part.text) break;
              }
              context.font = textFont;
            } else {
              if (error) context.fillStyle = errorColor;
              else if (['url', 'email', 'phone'].includes(p.type)) context.fillStyle = primary;
              // A title that wraps is drawn line by line, centred on the row.
              const split = p.type === 'title' && !error && lines[r] ? lines[r]! : [text];
              split.forEach((line, n) =>
                context.fillText(line, x + indent, cy + (n - (split.length - 1) / 2) * TITLE_LINE_HEIGHT),
              );
            }
            if (p.type === 'title') {
              context.globalAlpha = 1;
              const hover = r === hovered.current?.row;
              if (hover || ticked || selecting)
                drawCheck(context, x + (CHECK_GUTTER - CHECK_SIZE) / 2, cy, ticked, {
                  border: faint,
                  primary,
                  tick: background,
                  alpha: ticked || hover ? 1 : 0.6,
                });
              if (props.tree && row.hasChildren)
                drawChevron(
                  context,
                  x + CHECK_GUTTER + depth * TREE_INDENT + TREE_CONTROL_WIDTH / 2,
                  cy,
                  !props.collapsedItems.has(row._id),
                  strong,
                );
              if (hover || (props.engaged && r === end.row)) {
                // Hover controls sit over the end of the title on the cell's own background: Open, then the row menu.
                const menu = props.editable && !!props.databaseId;
                const controls = titleControls(width, menu);
                context.save();
                context.fillStyle = background;
                context.fillRect(x + controls.open.left - 6, y, width - controls.open.left + 6, h - 1);
                if (hover) {
                  context.fillStyle = fillHover;
                  context.fillRect(x + controls.open.left - 6, y, width - controls.open.left + 6, h - 1);
                }
                // Open: a 24 px secondary button (spec 3.8), its edge the strong hairline.
                context.beginPath();
                context.roundRect(x + controls.open.left + 0.5, cy - 11.5, controls.open.width - 1, 23, 6);
                context.fillStyle = background;
                context.fill();
                context.strokeStyle = borderStrong;
                context.stroke();
                context.fillStyle = foreground;
                context.font = `500 12px ${css.fontFamily}`;
                context.textAlign = 'center';
                context.fillText('Open', x + controls.open.left + controls.open.width / 2, cy);
                if (controls.menu) context.fillText('⋯', x + controls.menu.left + controls.menu.width / 2, cy);
                context.restore();
              }
            }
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
    repaint.current = paint;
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
  }, [
    scroll,
    size,
    height,
    rows,
    layout,
    tops,
    heights,
    lines,
    properties,
    widths,
    starts,
    frozen,
    range,
    end.column,
    end.row,
    labels,
    byId,
    pictureLoaded,
    offset,
    members,
    props.collapsedItems,
    props.databaseId,
    props.editable,
    props.checked,
    props.engaged,
    props.tree,
    props.trailing,
  ]);
  const hit = (event: React.PointerEvent | React.MouseEvent): Coordinate | null => {
    const el = scroll.current!;
    const rect = canvas.current!.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const pinned = widths.slice(0, frozen).reduce((a, b) => a + b, 0);
    const logicalX = x < pinned ? x : x + el.scrollLeft;
    const column = starts.findIndex((start, i) => logicalX >= start && logicalX < start + widths[i]);
    const row = rowAt(tops, event.clientY - rect.top + el.scrollTop);
    return column >= 0 && row >= 0 && row < rows.length ? { row, column } : null;
  };
  const accessibleValue = (row: DatabaseRow, property: Property) => {
    // A checkbox reads as its state, never as "true" or "false".
    if (property.type === 'checkbox' && !row.computedErrors?.[property.id])
      return row.values[property.id] === true ? 'Checked' : 'Not checked';
    if (property.type === 'title' && props.checked.has(row._id)) return `${labels(row, property)} (selected)`;
    const relation = row.relations?.[property.id];
    if (row.computedErrors?.[property.id] || property.type !== 'relation' || !relation) return labels(row, property);
    return (
      <>
        {relation.rows.map((link) => (
          <Link key={link.id} to={link.href} tabIndex={-1}>
            {link.title}{' '}
          </Link>
        ))}
        {!!relation.hidden && `${relation.hidden} restricted`}
      </>
    );
  };
  const active = rows[end.row];
  const property = properties[end.column];
  const activeCell = active && property && (
    <div
      ref={activeElement}
      key={property.id}
      role="gridcell"
      id={`${props.cellPrefix}-${active._id}-${property.id}`}
      aria-colindex={end.column + 1}
      aria-selected="true"
      aria-invalid={!!active.computedErrors?.[property.id]}
      className={`db-grid-cell db-selected ${property?.type === 'title' ? 'db-title-cell' : ''}`}
      data-cell={`${end.row}:${end.column}`}
      onPointerDown={(event) => {
        if (!event.currentTarget.contains(event.target as Node)) return;
        if ((event.target as HTMLElement).closest('input, textarea, select, button, a, summary')) return;
        canvas.current?.setPointerCapture(event.pointerId);
        scroll.current?.focus({ preventScroll: true });
        props.select({ ...end }, event.shiftKey);
      }}
      style={{
        width: widths[end.column],
        height: heights[end.row] ?? 36,
        left: starts[end.column],
        marginLeft: end.column < frozen ? starts[end.column] : undefined,
        position: end.column < frozen ? 'sticky' : 'absolute',
        pointerEvents: 'auto',
        zIndex: 4,
      }}
    >
      {property.type === 'title' && (
        <span className="db-row-check">
          <Checkbox
            aria-label={`Select ${labels(active, property) || 'row'}`}
            checked={props.checked.has(active._id)}
            onClick={(event) => {
              event.preventDefault();
              props.toggleCheck(end.row, event.shiftKey);
            }}
          />
        </span>
      )}
      {property.type === 'title' && props.tree && (
        <SubitemToggle
          row={active}
          collapsed={props.collapsedItems.has(active._id)}
          toggle={() => props.toggleItem(active._id)}
        />
      )}
      <div className="min-w-0 flex-1" style={{ opacity: active.contextOnly ? 0.65 : 1 }}>
        <Cell
          key={`${active._id}:${property.id}`}
          property={property}
          value={active.values[property.id]}
          relations={active.relations?.[property.id]}
          error={active.computedErrors?.[property.id]}
          editable={props.editable}
          members={members}
          commit={(value) => props.edit(active, { [property.id]: value })}
          selectOnEdit={active._id === props.newRowId && property.type === 'title'}
          onFinishEditing={active._id === props.newRowId && property.type === 'title' ? props.onLeaveNewRow : undefined}
          open={property.type === 'title' ? undefined : () => props.open(active)}
          upload={props.upload ? (files) => props.upload!(active, property, files) : undefined}
        />
      </div>
      {active.contextOnly && property.type === 'title' && <span className="sr-only"> (parent context)</span>}
      {property.type === 'title' && (
        <span className="db-title-actions">
          <Button variant="secondary" size="xs" className="db-title-open" onClick={() => props.open(active)}>
            Open
          </Button>
          {props.editable && props.databaseId && (
            <RowMenu key={active._id} databaseId={props.databaseId} row={active} />
          )}
        </span>
      )}
    </div>
  );
  return (
    // The rows' own height, not the canvas's: the canvas fits inside it, so painting can never grow the scroller.
    <div style={{ height: layout.total, width: totalWidth + (props.trailing ?? 0), position: 'relative' }}>
      <canvas
        ref={canvas}
        className="db-grid-canvas"
        aria-hidden="true"
        style={{
          width: size.width,
          height,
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
          const p = properties[next.column];
          const rect = canvas.current!.getBoundingClientRect();
          const x = starts[next.column] - (next.column < frozen ? 0 : scroll.current!.scrollLeft);
          const localX = event.clientX - rect.left - x;
          const row = rows[next.row];
          if (p.type === 'title') {
            const part = titleHit(localX, widths[next.column], {
              menu: props.editable && !!props.databaseId,
              depth: row.ancestors?.length ?? 0,
              tree: props.tree,
            });
            if (part === 'check') {
              props.toggleCheck(next.row, event.shiftKey);
              return;
            }
            props.select(next, event.shiftKey);
            if (part === 'toggle' && row.hasChildren) props.toggleItem(row._id);
            else if (part === 'open') props.open(row);
            else if (part === 'menu')
              requestAnimationFrame(() => {
                scroll.current?.querySelector<HTMLButtonElement>('[data-row-actions]')?.click();
                requestAnimationFrame(() =>
                  document.querySelector<HTMLElement>('[data-slot="dropdown-menu-content"] [role="menuitem"]')?.focus(),
                );
              });
            return;
          }
          props.select(next, event.shiftKey);
          if (p.type === 'relation' && !event.shiftKey) {
            // Measured in the chips' own font, as they were painted.
            const context = canvas.current!.getContext('2d')!;
            context.save();
            context.font = `12px ${getComputedStyle(canvas.current!).fontFamily}`;
            const chips = gridRelationChips(
              rows[next.row],
              p,
              widths[next.column],
              (text) => context.measureText(text).width,
              props.editable,
            );
            context.restore();
            const chip = chips.find((chip) => localX >= chip.left && localX < chip.left + chip.width);
            if (chip?.href) navigate(chip.href);
            else if (chip && ['edit', 'more'].includes(chip.kind))
              requestAnimationFrame(() =>
                scroll.current
                  ?.querySelector<HTMLElement>(`[data-cell="${next.row}:${next.column}"] button[aria-label]`)
                  ?.click(),
              );
          } else if (p.type === 'checkbox' && props.editable && !event.shiftKey)
            props.edit(rows[next.row], { [p.id]: rows[next.row].values[p.id] !== true });
        }}
        onPointerMove={(event) => {
          const nextHover = hit(event);
          event.currentTarget.title = nextHover ? labels(rows[nextHover.row], properties[nextHover.column]) : '';
          if (hovered.current?.row !== nextHover?.row) {
            hovered.current = nextHover;
            repaint.current?.();
          }
          if (event.buttons === 1) {
            const next = hit(event);
            if (next) props.select(next, true);
          }
        }}
        onPointerLeave={(event) => {
          event.currentTarget.title = '';
          hovered.current = null;
          repaint.current?.();
        }}
        onDoubleClick={(event) => {
          const next = hit(event);
          if (!next) return;
          const rect = canvas.current!.getBoundingClientRect();
          const x = starts[next.column] - (next.column < frozen ? 0 : scroll.current!.scrollLeft);
          const title = properties[next.column].type === 'title';
          if (title && event.clientX - rect.left - x < CHECK_GUTTER) return;
          // A name is edited in place like any other cell; a table that cannot be edited opens the row instead.
          if (title && !props.editable) props.open(rows[next.row]);
          else {
            const cell = scroll.current?.querySelector(`[data-cell="${next.row}:${next.column}"]`);
            cell?.querySelector<HTMLElement>(title ? '.db-cell-edit' : '.db-cell-edit, button[aria-label]')?.click();
          }
        }}
      />
      {props.indexes.map((r) =>
        props.engaged && r === end.row && active && property ? (
          <div
            key={active._id}
            role="row"
            aria-rowindex={offset + r + 2}
            aria-level={(active.ancestors?.length ?? 0) + 1}
            aria-expanded={active.hasChildren ? !props.collapsedItems.has(active._id) : undefined}
            style={{ position: 'absolute', top: tops[r], width: totalWidth, height: heights[r], pointerEvents: 'none' }}
          >
            {[...new Set([...props.visibleColumns, end.column])]
              .sort((a, b) => a - b)
              .map((i) =>
                i === end.column ? (
                  activeCell
                ) : (
                  <span
                    className="sr-only"
                    id={`${props.cellPrefix}-${active._id}-${properties[i].id}`}
                    role="gridcell"
                    aria-colindex={i + 1}
                    aria-selected={r >= range.top && r <= range.bottom && i >= range.left && i <= range.right}
                    aria-invalid={!!active.computedErrors?.[properties[i].id]}
                    key={properties[i].id}
                  >
                    {accessibleValue(active, properties[i])}
                    {active.contextOnly && i === 0 && <span> (parent context)</span>}
                  </span>
                ),
              )}
          </div>
        ) : (
          <div
            className="db-grid-row sr-only"
            role="row"
            aria-rowindex={offset + r + 2}
            aria-level={(rows[r].ancestors?.length ?? 0) + 1}
            aria-expanded={rows[r].hasChildren ? !props.collapsedItems.has(rows[r]._id) : undefined}
            key={rows[r]._id}
          >
            {props.visibleColumns.map((i) => (
              <span
                id={`${props.cellPrefix}-${rows[r]._id}-${properties[i].id}`}
                role="gridcell"
                aria-colindex={i + 1}
                aria-selected={r >= range.top && r <= range.bottom && i >= range.left && i <= range.right}
                aria-invalid={!!rows[r].computedErrors?.[properties[i].id]}
                key={properties[i].id}
              >
                {accessibleValue(rows[r], properties[i])}
                {rows[r].contextOnly && i === 0 && <span> (parent context)</span>}
              </span>
            ))}
          </div>
        ),
      )}
    </div>
  );
}
