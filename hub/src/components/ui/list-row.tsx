import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type Ref,
} from 'react';
import { Link } from 'react-router';
import { ContextMenu as ContextMenuPrimitive } from '@base-ui/react/context-menu';
import { Menu as MenuPrimitive } from '@base-ui/react/menu';
import { ChevronRight, MoreHorizontal, Plus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Hint } from '@/components/Hint';
import { ContextMenuPopup, MenuPopup, MenuSheet, menuSize, SHEET_AFTER, type MenuItemSpec } from './context-menu';
import { useIsMobile } from '@/hooks/use-mobile';
import { composing, typingIn } from '@/lib/keys';
import { cn } from '@/lib/utils';
import './list-row.css';

/**
 * The one row and the one list (docs/design/kernel-ui-spec.md 3.1).
 *
 * Anatomy, left to right: an 8 px gutter that holds the waiting dot and nothing else, the checkbox (on hover, focus
 * or once any row is selected), the lead cells on the list's `columns`, the title with its inline meta, then the
 * trailing cells on `trailingColumns`, the attention button, persistent actions and the hover "⋯". Lists sit straight
 * on the panel: no dividers, hover --fill-hover, selected and current --fill-selected, and inside a filled row text-3
 * and text-4 lift to text-2 (the lift rule, 2.2), so screens never do it by hand.
 *
 * Heights per density: compact 32, default 36, two-line 52; on a phone 44, 52 and 60.
 *
 * Keys, when a row has focus (the list is one tab stop): Up and Down (or J and K) move, Home and End jump, Enter
 * opens, Space or X selects (Shift for a range), Shift+F10 opens the row's menu. In a tree, Right expands or steps
 * into the first child and Left collapses or steps out to the parent.
 *
 * One menu per list: right click on a row, a long press on touch, and the hover "⋯" all open the row's `menu`. On a
 * phone a menu past six items opens as a bottom sheet.
 */
export type ListDensity = 'compact' | 'default' | 'two-line';

/**
 * Where the list sits. `column` (default): in a `list` or `read` body, rows bleed 12 px past the column so the lead
 * lines up with the section title and the hover fill reaches past the text. `full`: edge to edge in a `full` body,
 * lead at 24 px, no radius, group headers on a --raised band. `flush`: inside a card or popover, no bleed.
 */
export type ListLayout = 'column' | 'full' | 'flush';

export type ListProps = {
  'aria-label': string;
  'density'?: ListDensity;
  /** Widths of the lead cells, e.g. ['16px', '56px', '16px']. */
  'columns'?: string[];
  /** Widths of the trailing cells, e.g. ['20px', '64px']. */
  'trailingColumns'?: string[];
  /** 'tree' switches the roles to tree and treeitem (Knowledge, folders). */
  'mode'?: 'grid' | 'tree';
  /** A virtualiser owns the arrow keys, since not every row is mounted. */
  'virtual'?: boolean;
  'layout'?: ListLayout;
  /**
   * Keep the tick box slot or the "⋯" slot on every row, so a list where only some rows can be selected or have a
   * menu still lines up (a released log entry beside ones that can go into a release).
   */
  'reserve'?: { check?: boolean; menu?: boolean };
  'className'?: string;
  'style'?: CSSProperties;
  'ref'?: Ref<HTMLDivElement>;
  'children'?: ReactNode;
};

export type ListRowProps = {
  title: ReactNode;
  titleWeight?: 400 | 500;
  /** The second line of a two-line row, 12 text-2. */
  secondary?: ReactNode;
  /** Inline after the title, 12 text-3. */
  meta?: ReactNode;
  /** Cells laid on List's `columns`: priority, key, status glyph. */
  lead?: ReactNode[];
  /** Cells laid on List's `trailingColumns`: avatar, time. */
  trailing?: ReactNode[];
  href?: string;
  onOpen?: () => void;
  /** The keyboard current row of the screen's cursor (J and K). */
  current?: boolean;
  selected?: boolean;
  /** `range` is true for Shift-click or Shift+Space: select from the last picked row to this one. */
  onSelectedChange?: (value: boolean, range: boolean) => void;
  /** The tick box's name; defaults to "Select <title>". Give one where titles repeat, such as grouped mentions. */
  checkLabel?: string;
  /** Waits on the viewer: the orange dot in the gutter. */
  waiting?: boolean;
  /** Shown only while the row is hovered or current. */
  attention?: ReactNode;
  /** Always visible, such as a role Select in Members. */
  persistentActions?: ReactNode;
  /** One source for the hover "⋯", the context menu and the phone sheet. */
  menu?: MenuItemSpec[];
  depth?: number;
  expanded?: boolean;
  onExpandedChange?: (value: boolean) => void;
  /** Makes the row draggable, with this value under `application/x-krnl-ref`. */
  dragData?: string;
  /** Makes the row a drop target for a dragged ref. */
  onDropRef?: (ref: string) => void;
  disabled?: boolean;
  /** Active route: selected fill and a 500 title. */
  active?: boolean;
  /** The accessible name of the "⋯" and the phone sheet; defaults to "More actions". */
  menuLabel?: string;
  style?: CSSProperties;
  className?: string;
  ref?: Ref<HTMLDivElement>;
};

export type ListGroupProps = {
  label: string;
  count?: number;
  /** A 14 px glyph before the label, such as the group's status. */
  icon?: ReactNode;
  collapsible?: boolean;
  collapsed?: boolean;
  onCollapsedChange?: (value: boolean) => void;
  onAdd?: () => void;
  /** The accessible name of the "+"; defaults to "Add to <label>". */
  addLabel?: string;
};

/** The MIME type a dragged row carries its ref under. */
export const DRAG_TYPE = 'application/x-krnl-ref';

const HEIGHT: Record<ListDensity, string> = { 'compact': 'h-8', 'default': 'h-9', 'two-line': 'h-13' };

type ListShape = {
  density: ListDensity;
  columns: string[];
  trailingColumns: string[];
  mode: 'grid' | 'tree';
  layout: ListLayout;
  reserveCheck: boolean;
  reserveMenu: boolean;
  menus: Map<string, MenuItemSpec[]>;
  handle: MenuPrimitive.Handle<MenuItemSpec[]>;
  openSheet: (items: MenuItemSpec[]) => void;
  mobile: boolean;
};

const ListContext = createContext<ListShape | null>(null);

function useList(): ListShape {
  const shape = useContext(ListContext);
  if (!shape) throw new Error('ListRow and ListGroup go inside a List');
  return shape;
}

const ROW = '[data-slot=list-row]';

/** The rows of this list (not of a list nested in it), in order. */
function rowsOf(list: HTMLElement, all = false): HTMLElement[] {
  return [...list.querySelectorAll<HTMLElement>(ROW)].filter(
    (r) => r.closest('[data-slot=list]') === list && (all || r.getAttribute('aria-disabled') !== 'true'),
  );
}

function rowOf(target: EventTarget | null): HTMLElement | null {
  return target instanceof Element ? target.closest<HTMLElement>(ROW) : null;
}

/** Makes `row` the list's one tab stop. */
function makeStop(list: HTMLElement, row: HTMLElement) {
  for (const r of rowsOf(list, true)) if (r !== row && r.tabIndex === 0) r.tabIndex = -1;
  row.tabIndex = 0;
}

function focusRow(list: HTMLElement, row: HTMLElement | undefined) {
  if (!row) return;
  makeStop(list, row);
  row.focus();
}

export function List({
  density = 'default',
  columns = [],
  trailingColumns = [],
  mode = 'grid',
  virtual,
  layout = 'column',
  reserve,
  className,
  style,
  ref,
  children,
  ...rest
}: ListProps) {
  const own = useRef<HTMLDivElement | null>(null);
  const [menus] = useState(() => new Map<string, MenuItemSpec[]>());
  const [handle] = useState(() => MenuPrimitive.createHandle<MenuItemSpec[]>());
  const mobile = useIsMobile();
  const [context, setContext] = useState<{ open: boolean; items: MenuItemSpec[]; row: HTMLElement | null }>({
    open: false,
    items: [],
    row: null,
  });
  const pressed = useRef<HTMLElement | null>(null);
  const [sheet, setSheet] = useState<{ open: boolean; items: MenuItemSpec[] }>({ open: false, items: [] });
  const openSheet = useCallback((items: MenuItemSpec[]) => setSheet({ open: true, items }), []);

  const setRef = useCallback(
    (el: HTMLDivElement | null) => {
      own.current = el;
      if (typeof ref === 'function') ref(el);
      else if (ref) ref.current = el;
    },
    [ref],
  );

  // One tab stop: the current row, else the last focused one, else the first.
  useLayoutEffect(() => {
    const list = own.current;
    if (!list) return;
    const rows = rowsOf(list);
    if (!rows.length) return;
    const stop = rows.find((r) => r.tabIndex === 0);
    const current = rows.find((r) => r.hasAttribute('data-current'));
    if (list.contains(document.activeElement) && stop) return;
    const next = current ?? stop ?? rows[0];
    if (next !== stop || !stop) makeStop(list, next);
  });

  // The row whose menu is open keeps the selected fill.
  useEffect(() => {
    const row = context.open ? context.row : null;
    row?.setAttribute('data-menu-open', '');
    return () => row?.removeAttribute('data-menu-open');
  }, [context.open, context.row]);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const list = own.current;
    const row = rowOf(e.target);
    if (!list || !row || e.defaultPrevented || e.altKey || e.metaKey || e.ctrlKey || typingIn(e.target)) return;
    if (row.closest('[data-slot=list]') !== list) return;
    const rows = rowsOf(list);
    const at = rows.indexOf(row);
    const key = e.key;
    let target: HTMLElement | undefined;
    if (!virtual && (key === 'ArrowDown' || key === 'j')) target = rows[Math.min(at + 1, rows.length - 1)];
    else if (!virtual && (key === 'ArrowUp' || key === 'k')) target = rows[Math.max(at - 1, 0)];
    else if (!virtual && key === 'Home') target = rows[0];
    else if (!virtual && key === 'End') target = rows[rows.length - 1];
    else if (mode === 'tree' && (key === 'ArrowRight' || key === 'ArrowLeft')) {
      const expanded = row.getAttribute('aria-expanded');
      const toggle = row.querySelector<HTMLElement>('[data-slot=tree-toggle]');
      if (key === 'ArrowRight') {
        if (expanded === 'false' && toggle) toggle.click();
        else if (expanded === 'true' && !virtual) target = rows[at + 1];
      } else if (expanded === 'true' && toggle) toggle.click();
      else if (!virtual) {
        const level = Number(row.getAttribute('aria-level') ?? 1);
        target = rows
          .slice(0, at)
          .reverse()
          .find((r) => Number(r.getAttribute('aria-level') ?? 1) < level);
      }
    } else return;
    e.preventDefault();
    e.stopPropagation();
    if (target && target !== row) focusRow(list, target);
  };

  const pick = (target: EventTarget | null) => {
    const row = rowOf(target);
    pressed.current = row && row.closest('[data-slot=list]') === own.current ? row : null;
    return pressed.current;
  };

  // The widths are compared by value, so an array literal in JSX does not redraw every row.
  const leadKey = columns.join('|');
  const trailKey = trailingColumns.join('|');
  const shape = useMemo<ListShape>(
    () => ({
      density,
      columns: leadKey ? leadKey.split('|') : [],
      trailingColumns: trailKey ? trailKey.split('|') : [],
      mode,
      layout,
      reserveCheck: !!reserve?.check,
      reserveMenu: !!reserve?.menu,
      menus,
      handle,
      openSheet,
      mobile,
    }),
    [density, leadKey, trailKey, mode, layout, reserve?.check, reserve?.menu, menus, handle, openSheet, mobile],
  );

  return (
    <ListContext.Provider value={shape}>
      <ContextMenuPrimitive.Root
        open={context.open}
        onOpenChange={(open) => {
          if (!open) return setContext((c) => ({ ...c, open: false }));
          const row = pressed.current;
          const items = row && menus.get(row.dataset.rowKey ?? '');
          if (!row || !items || !menuSize(items)) return;
          if (mobile && menuSize(items) > SHEET_AFTER) return openSheet(items);
          setContext({ open: true, items, row });
        }}
      >
        <ContextMenuPrimitive.Trigger
          render={<div />}
          ref={setRef}
          role={mode === 'tree' ? 'tree' : 'grid'}
          aria-label={rest['aria-label']}
          data-slot="list"
          data-density={density}
          data-layout={layout}
          style={style}
          className={cn('flex flex-col', layout === 'column' && '-mx-3', className)}
          onKeyDown={onKeyDown}
          onFocus={(e) => {
            const row = rowOf(e.target);
            if (row && own.current && row.closest('[data-slot=list]') === own.current) makeStop(own.current, row);
          }}
          onContextMenu={(e) => {
            const row = pick(e.target);
            const field = typingIn(e.target);
            if (field || !row || !menuSize(menus.get(row.dataset.rowKey ?? '') ?? [])) {
              // No menu here: the browser keeps its own (a field's spelling, a link's "open in new tab").
              e.preventBaseUIHandler();
              e.stopPropagation();
            }
          }}
          onTouchStart={(e) => {
            pick(e.target);
          }}
        >
          {children}
        </ContextMenuPrimitive.Trigger>
        {context.items.length > 0 && <ContextMenuPopup items={context.items} />}
      </ContextMenuPrimitive.Root>
      <MenuPrimitive.Root handle={handle}>
        {({ payload }: { payload: MenuItemSpec[] | undefined }) => (payload ? <MenuPopup items={payload} /> : null)}
      </MenuPrimitive.Root>
      <MenuSheet items={sheet.items} open={sheet.open} onOpenChange={(open) => setSheet((s) => ({ ...s, open }))} />
    </ListContext.Provider>
  );
}

const ROW_PAD: Record<ListLayout, string> = {
  column: 'pr-3 pl-0 rounded-md',
  flush: 'pr-3 pl-0 rounded-md',
  full: 'pr-6 pl-3 rounded-none',
};

export function ListGroup({
  label,
  count,
  icon,
  collapsible,
  collapsed,
  onCollapsedChange,
  onAdd,
  addLabel,
}: ListGroupProps) {
  const { layout, mode } = useList();
  const tree = mode === 'tree';
  const heading = (
    <>
      {collapsible && (
        <ChevronRight
          aria-hidden
          className={cn(
            'size-4 shrink-0 text-faint-foreground transition-transform duration-(--dur-fast) ease-(--ease-standard)',
            !collapsed && 'rotate-90',
          )}
        />
      )}
      {icon && <span className="flex size-4 shrink-0 items-center justify-center">{icon}</span>}
      <span className="truncate">{label}</span>
      {count !== undefined && <span className="font-normal text-subtle-foreground tabular-nums">{count}</span>}
    </>
  );
  return (
    <div
      role={tree ? 'none' : 'row'}
      data-slot="list-group"
      data-layout={layout}
      className={cn(
        'group/list-group flex h-8 shrink-0 items-center gap-2 type-label',
        ROW_PAD[layout],
        layout === 'full' ? 'bg-raised' : 'mt-2 first:mt-0',
      )}
    >
      <div role={tree ? undefined : 'columnheader'} className="flex min-w-0 flex-1 items-center gap-2 self-stretch">
        {/* The gutter, so the label lines up with the rows' lead. */}
        <span className="w-1 shrink-0" aria-hidden />
        {collapsible ? (
          <button
            type="button"
            aria-expanded={!collapsed}
            onClick={() => onCollapsedChange?.(!collapsed)}
            className="-ml-1 flex min-w-0 items-center gap-2 self-stretch rounded-md pr-2 pl-1 hover:text-muted-foreground"
          >
            {heading}
          </button>
        ) : (
          <span className="flex min-w-0 items-center gap-2">{heading}</span>
        )}
      </div>
      {onAdd && (
        <span role={tree ? undefined : 'gridcell'} className="flex shrink-0 items-center">
          <Hint label={addLabel ?? `Add to ${label}`}>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={addLabel ?? `Add to ${label}`}
              onClick={onAdd}
              data-slot="group-add"
              className="text-faint-foreground"
            >
              <Plus aria-hidden />
            </Button>
          </Hint>
        </span>
      )}
    </div>
  );
}

/** Controls inside a row act on their own: a click on them never opens the row. */
const CONTROL =
  'button, a, input, textarea, select, label, [role=checkbox], [role=button], [role=menuitem], [role=combobox], [data-slot=tree-toggle]';

export function ListRow({
  title,
  titleWeight = 400,
  secondary,
  meta,
  lead = [],
  trailing = [],
  href,
  onOpen,
  current,
  selected,
  onSelectedChange,
  checkLabel,
  waiting,
  attention,
  persistentActions,
  menu,
  depth = 0,
  expanded,
  onExpandedChange,
  dragData,
  onDropRef,
  disabled,
  active,
  menuLabel = 'More actions',
  style,
  className,
  ref,
}: ListRowProps) {
  const { density, columns, trailingColumns, mode, layout, reserveCheck, reserveMenu, menus, handle, openSheet, mobile } =
    useList();
  const key = useId();
  const own = useRef<HTMLDivElement | null>(null);
  const link = useRef<HTMLAnchorElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  const [over, setOver] = useState(false);
  const tree = mode === 'tree';
  const hasMenu = !!menu && menuSize(menu) > 0;
  const asSheet = hasMenu && mobile && menuSize(menu) > SHEET_AFTER;

  // The list reads the row's menu on right click, so the menu is never built twice.
  useLayoutEffect(() => {
    if (hasMenu) menus.set(key, menu);
    else menus.delete(key);
    return () => {
      menus.delete(key);
    };
  }, [menus, key, menu, hasMenu]);

  // A row that becomes current scrolls into view, and takes focus when the list already has it.
  useEffect(() => {
    const row = own.current;
    if (!current || !row) return;
    row.scrollIntoView?.({ block: 'nearest' });
    const list = row.closest<HTMLElement>('[data-slot=list]');
    if (list && list.contains(document.activeElement) && document.activeElement !== row) focusRow(list, row);
  }, [current]);

  const setRef = useCallback(
    (el: HTMLDivElement | null) => {
      own.current = el;
      if (typeof ref === 'function') ref(el);
      else if (ref) ref.current = el;
    },
    [ref],
  );

  const open = () => {
    if (disabled) return;
    if (href) link.current?.click();
    else onOpen?.();
  };

  const onClick = (e: MouseEvent<HTMLDivElement>) => {
    if (e.defaultPrevented || disabled) return;
    const control = e.target instanceof Element ? e.target.closest(CONTROL) : null;
    if (control && control !== link.current && own.current?.contains(control)) return;
    if (e.shiftKey && onSelectedChange) {
      e.preventDefault();
      onSelectedChange(true, true);
      return;
    }
    if (!href) onOpen?.();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget || e.defaultPrevented || e.altKey || e.metaKey || e.ctrlKey || composing(e))
      return;
    if (e.key === 'Enter') {
      e.preventDefault();
      open();
    } else if ((e.key === ' ' || e.key === 'x' || e.key === 'X') && onSelectedChange && !disabled) {
      e.preventDefault();
      onSelectedChange(!selected, e.shiftKey);
    } else if ((e.key === 'F10' && e.shiftKey) || e.key === 'ContextMenu') {
      if (!hasMenu) return;
      e.preventDefault();
      if (asSheet) openSheet(menu);
      else menuButton.current?.click();
    }
  };

  const drag = dragData
    ? {
        draggable: true,
        onDragStart: (e: DragEvent<HTMLDivElement>) => {
          e.dataTransfer.setData(DRAG_TYPE, dragData);
          e.dataTransfer.effectAllowed = 'copyMove';
        },
      }
    : {};
  const drop = onDropRef
    ? {
        onDragOver: (e: DragEvent<HTMLDivElement>) => {
          if (!e.dataTransfer.types.includes(DRAG_TYPE)) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = 'move';
          if (!over) setOver(true);
        },
        onDragLeave: (e: DragEvent<HTMLDivElement>) => {
          if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) setOver(false);
        },
        onDrop: (e: DragEvent<HTMLDivElement>) => {
          const value = e.dataTransfer.getData(DRAG_TYPE);
          setOver(false);
          if (!value || value === dragData) return;
          e.preventDefault();
          onDropRef(value);
        },
      }
    : {};

  const lifted = !!(current || selected || active);
  const twoLine = density === 'two-line' || !!secondary;
  const indent = depth ? depth * 20 : 0;
  const expandable = tree && expanded !== undefined;

  return (
    <div
      ref={setRef}
      role={tree ? 'treeitem' : 'row'}
      tabIndex={-1}
      aria-selected={onSelectedChange || selected !== undefined ? !!selected : undefined}
      aria-current={active ? 'page' : undefined}
      aria-level={tree ? depth + 1 : undefined}
      aria-expanded={expandable ? !!expanded : undefined}
      aria-disabled={disabled || undefined}
      data-slot="list-row"
      data-row-key={key}
      data-density={density}
      data-layout={layout}
      data-current={current ? '' : undefined}
      data-active={active ? '' : undefined}
      data-waiting={waiting ? '' : undefined}
      data-lifted={lifted ? '' : undefined}
      data-drop-over={over ? '' : undefined}
      onClick={onClick}
      onKeyDown={onKeyDown}
      {...drag}
      {...drop}
      style={style}
      className={cn(
        'group/row relative flex shrink-0 items-center text-sm select-none',
        HEIGHT[density],
        ROW_PAD[layout],
        disabled ? 'text-subtle-foreground' : 'text-foreground',
        className,
      )}
    >
      {/* The gutter: the waiting dot and nothing else (spec 5.7 c). */}
      <span
        data-slot="row-gutter"
        className="mr-1 flex w-2 shrink-0 items-center justify-center self-stretch"
        aria-hidden
      >
        {waiting && <span data-slot="waiting-dot" className="size-1.5 rounded-full bg-brand" />}
      </span>
      <div className="flex min-w-0 flex-1 items-center gap-3 self-stretch">
        {onSelectedChange && (
          <span role={tree ? undefined : 'gridcell'} className="relative z-1 flex shrink-0">
            <Checkbox
              data-slot="row-check"
              aria-label={checkLabel ?? (typeof title === 'string' ? `Select ${title}` : 'Select row')}
              checked={!!selected}
              disabled={disabled}
              tabIndex={-1}
              onCheckedChange={(v, details) => {
                const ev = details.event as unknown as { shiftKey?: boolean } | undefined;
                onSelectedChange(!!v, !!ev?.shiftKey);
              }}
            />
          </span>
        )}
        {!onSelectedChange && reserveCheck && (
          // The same box, unseen, so this row's title starts where a selectable row's does.
          <span data-slot="row-check-space" aria-hidden className="invisible flex shrink-0">
            <Checkbox tabIndex={-1} disabled />
          </span>
        )}
        {tree && (
          <span className="flex shrink-0 items-center" style={{ marginLeft: indent || undefined }}>
            {expandable ? (
              <span
                data-slot="tree-toggle"
                aria-hidden
                onClick={(e) => {
                  e.stopPropagation();
                  onExpandedChange?.(!expanded);
                }}
                className="relative z-1 flex size-4 items-center justify-center rounded-xs text-faint-foreground hover:text-foreground"
              >
                <ChevronRight
                  className={cn(
                    'size-4 transition-transform duration-(--dur-fast) ease-(--ease-standard)',
                    expanded && 'rotate-90',
                  )}
                />
              </span>
            ) : (
              <span className="size-4" />
            )}
          </span>
        )}
        {lead.map((cell, i) => (
          <span
            key={i}
            role={tree ? undefined : 'gridcell'}
            data-slot="row-lead"
            className="flex shrink-0 items-center"
            style={{ width: columns[i], marginLeft: i === 0 && !tree && indent ? indent : undefined }}
          >
            {cell}
          </span>
        ))}
        <span
          role={tree ? undefined : 'gridcell'}
          data-slot="row-title"
          className={cn('flex min-w-0 flex-1 flex-col justify-center', twoLine && 'gap-0.5')}
          style={{ marginLeft: !tree && !lead.length && indent ? indent : undefined }}
        >
          <span className="flex min-w-0 items-baseline gap-2">
            <span
              data-slot="row-title-text"
              className={cn('max-w-full min-w-0 shrink-0 truncate', (titleWeight === 500 || active) && 'font-medium')}
            >
              {href ? (
                <Link
                  ref={link}
                  to={href}
                  tabIndex={-1}
                  draggable={dragData ? false : undefined}
                  data-slot="row-link"
                  aria-disabled={disabled || undefined}
                  onClick={(e) => {
                    if (disabled) e.preventDefault();
                    else if (e.shiftKey && onSelectedChange) {
                      e.preventDefault();
                      onSelectedChange(true, true);
                    }
                  }}
                  className="outline-none after:absolute after:inset-0 after:content-['']"
                >
                  {title}
                </Link>
              ) : (
                title
              )}
            </span>
            {meta && (
              <span data-slot="row-meta" className="min-w-0 shrink truncate text-xs text-subtle-foreground">
                {meta}
              </span>
            )}
          </span>
          {secondary && <span className="truncate text-xs text-muted-foreground">{secondary}</span>}
        </span>
        {attention && (
          <span
            role={tree ? undefined : 'gridcell'}
            data-slot="row-attention"
            className="relative z-1 shrink-0 items-center"
          >
            {attention}
          </span>
        )}
        {trailing.length > 0 && (
          <span data-slot="row-trailing" className="flex shrink-0 items-center gap-2">
            {trailing.map((cell, i) => (
              <span
                key={i}
                role={tree ? undefined : 'gridcell'}
                data-slot="row-trailing-cell"
                className="flex shrink-0 items-center justify-end text-xs text-subtle-foreground tabular-nums"
                style={{ width: trailingColumns[i] }}
              >
                {cell}
              </span>
            ))}
          </span>
        )}
        {persistentActions && (
          <span
            role={tree ? undefined : 'gridcell'}
            data-slot="row-persistent"
            className="relative z-1 flex shrink-0 items-center gap-1"
          >
            {persistentActions}
          </span>
        )}
        {hasMenu && (
          <span
            role={tree ? undefined : 'gridcell'}
            data-slot="row-menu"
            className="relative z-1 -mr-1 flex shrink-0 items-center"
          >
            {asSheet ? (
              <Button
                ref={menuButton}
                variant="ghost"
                size="icon-xs"
                aria-label={menuLabel}
                tabIndex={-1}
                onClick={() => openSheet(menu)}
              >
                <MoreHorizontal aria-hidden />
              </Button>
            ) : (
              <Hint label={menuLabel}>
                <MenuPrimitive.Trigger
                  handle={handle}
                  payload={menu}
                  ref={menuButton}
                  // The name sits on the trigger, where the Hint reads it, so the hint is not said twice.
                  aria-label={menuLabel}
                  render={<Button variant="ghost" size="icon-xs" tabIndex={-1} />}
                >
                  <MoreHorizontal aria-hidden />
                </MenuPrimitive.Trigger>
              </Hint>
            )}
          </span>
        )}
        {!hasMenu && reserveMenu && (
          // The "⋯" slot, unseen, so trailing cells line up with the rows that have a menu. It keeps the slot's name so
          // the phone rules size it as they size a real one.
          <span data-slot="row-menu" data-placeholder="" aria-hidden className="invisible relative -mr-1 flex shrink-0 items-center">
            <Button variant="ghost" size="icon-xs" tabIndex={-1} disabled>
              <MoreHorizontal aria-hidden />
            </Button>
          </span>
        )}
      </div>
    </div>
  );
}
