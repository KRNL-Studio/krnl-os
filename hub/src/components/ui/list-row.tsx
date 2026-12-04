import { createContext, useContext, type CSSProperties, type ReactNode, type Ref } from 'react';
import { Link } from 'react-router';
import { ChevronRight, Plus } from 'lucide-react';
import { Checkbox } from '@/components/ui/checkbox';
import { cn } from '@/lib/utils';
import type { MenuItemSpec } from './context-menu';

/**
 * The one row (docs/design/kernel-ui-spec.md 3.1). Left to right: an 8 px gutter for the waiting dot, the checkbox,
 * lead cells, the title, inline meta, then trailing cells and actions. Lists sit straight on the panel with no
 * dividers; hover is --fill-hover and selection --fill-selected.
 *
 * Contract from wave 2.0: these props are final and this is a plain fallback that lays the slots out. Wave 2b owns
 * the file and adds keyboard movement, the hover "⋯" and context menu, the phone sheet, drag and tree keys.
 */
export type ListDensity = 'compact' | 'default' | 'two-line';

export type ListProps = {
  'aria-label': string;
  density?: ListDensity;
  /** Widths of the lead cells, e.g. ['16px', '56px', '16px']. */
  columns?: string[];
  /** Widths of the trailing cells, e.g. ['20px', '64px']. */
  trailingColumns?: string[];
  /** 'tree' switches the roles to tree and treeitem (Knowledge, folders). */
  mode?: 'grid' | 'tree';
  /** A virtualiser owns the arrow keys, since not every row is mounted. */
  virtual?: boolean;
  className?: string;
  children?: ReactNode;
};

export type ListRowProps = {
  title: ReactNode;
  titleWeight?: 400 | 500;
  secondary?: ReactNode;
  meta?: ReactNode;
  /** Cells laid on List's `columns`: priority, key, status glyph. */
  lead?: ReactNode[];
  /** Cells laid on List's `trailingColumns`: avatar, time. */
  trailing?: ReactNode[];
  href?: string;
  onOpen?: () => void;
  current?: boolean;
  selected?: boolean;
  onSelectedChange?: (value: boolean, range: boolean) => void;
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
  dragData?: string;
  onDropRef?: (ref: string) => void;
  disabled?: boolean;
  /** Active route: selected fill and a 500 title. */
  active?: boolean;
  style?: CSSProperties;
  className?: string;
  ref?: Ref<HTMLDivElement>;
};

export type ListGroupProps = {
  label: string;
  count?: number;
  collapsible?: boolean;
  collapsed?: boolean;
  onCollapsedChange?: (value: boolean) => void;
  onAdd?: () => void;
};

type ListShape = { density: ListDensity; columns: string[]; trailingColumns: string[]; mode: 'grid' | 'tree' };
const ListContext = createContext<ListShape>({ density: 'default', columns: [], trailingColumns: [], mode: 'grid' });

const HEIGHT: Record<ListDensity, string> = { compact: 'h-8', default: 'h-9', 'two-line': 'h-13' };

export function List({ density = 'default', columns = [], trailingColumns = [], mode = 'grid', className, children, ...rest }: ListProps) {
  return (
    <ListContext.Provider value={{ density, columns, trailingColumns, mode }}>
      <div
        role={mode === 'tree' ? 'tree' : 'grid'}
        aria-label={rest['aria-label']}
        data-slot="list"
        data-density={density}
        className={cn('flex flex-col', className)}
      >
        {children}
      </div>
    </ListContext.Provider>
  );
}

export function ListGroup({ label, count, collapsible, collapsed, onCollapsedChange, onAdd }: ListGroupProps) {
  return (
    <div role="row" data-slot="list-group" className="group/list-group flex h-8 items-center gap-2 pr-2 pl-3">
      <div role="gridcell" className="flex min-w-0 flex-1 items-center gap-2">
        {collapsible && (
          <button
            type="button"
            aria-label={collapsed ? `Show ${label}` : `Hide ${label}`}
            aria-expanded={!collapsed}
            onClick={() => onCollapsedChange?.(!collapsed)}
            className="flex size-4 items-center justify-center text-faint-foreground"
          >
            <ChevronRight className={cn('size-3.5', !collapsed && 'rotate-90')} aria-hidden />
          </button>
        )}
        <span className="type-label truncate">{label}</span>
        {count !== undefined && <span className="text-xs text-subtle-foreground tabular-nums">{count}</span>}
      </div>
      {onAdd && (
        <button
          type="button"
          aria-label={`Add to ${label}`}
          onClick={onAdd}
          className="flex size-6 items-center justify-center rounded-md text-faint-foreground opacity-0 group-hover/list-group:opacity-100 hover:bg-fill-hover hover:text-foreground focus-visible:opacity-100"
        >
          <Plus className="size-3.5" aria-hidden />
        </button>
      )}
    </div>
  );
}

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
  waiting,
  attention,
  persistentActions,
  depth = 0,
  expanded,
  disabled,
  active,
  style,
  className,
  ref,
}: ListRowProps) {
  const { density, columns, trailingColumns, mode } = useContext(ListContext);
  const tree = mode === 'tree';
  const lifted = current || selected || active;
  return (
    <div
      ref={ref}
      role={tree ? 'treeitem' : 'row'}
      aria-selected={selected ?? undefined}
      aria-level={tree ? depth + 1 : undefined}
      aria-expanded={tree ? expanded : undefined}
      aria-disabled={disabled || undefined}
      data-slot="list-row"
      data-current={current ? '' : undefined}
      data-waiting={waiting ? '' : undefined}
      onClick={href || disabled ? undefined : onOpen}
      style={style}
      className={cn(
        'group/row relative flex shrink-0 items-center gap-3 rounded-md pr-3 text-sm transition-colors duration-(--dur-fast) ease-(--ease-standard) select-none hover:duration-0',
        HEIGHT[density],
        lifted ? 'bg-fill-selected' : !disabled && 'hover:bg-fill-hover',
        disabled ? 'text-subtle-foreground' : 'text-foreground',
        className,
      )}
    >
      {/* The gutter: the waiting dot and nothing else. */}
      <span className="flex w-2 shrink-0 items-center justify-center self-stretch" aria-hidden>
        {waiting && <span className="size-1.5 rounded-full bg-brand" />}
      </span>
      {onSelectedChange && (
        <span role="gridcell" className="relative z-1 flex shrink-0">
          <Checkbox
            aria-label="Select"
            checked={!!selected}
            onCheckedChange={(v, e) => onSelectedChange(!!v, !!(e.event as MouseEvent | undefined)?.shiftKey)}
          />
        </span>
      )}
      {lead.map((cell, i) => (
        <span
          key={i}
          role="gridcell"
          className="flex shrink-0 items-center"
          style={{ width: columns[i], marginLeft: i === 0 && depth ? depth * 20 : undefined }}
        >
          {cell}
        </span>
      ))}
      <span role="gridcell" className="flex min-w-0 flex-1 flex-col justify-center">
        <span className="flex min-w-0 items-baseline gap-2">
          <span className={cn('truncate', (titleWeight === 500 || active) && 'font-medium')}>
            {href ? (
              <Link to={href} className="outline-none after:absolute after:inset-0 after:rounded-md focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-ring">
                {title}
              </Link>
            ) : (
              title
            )}
          </span>
          {meta && <span className={cn('shrink-0 text-xs', lifted ? 'text-muted-foreground' : 'text-subtle-foreground group-hover/row:text-muted-foreground')}>{meta}</span>}
        </span>
        {secondary && <span className="truncate text-xs text-muted-foreground">{secondary}</span>}
      </span>
      {attention && (
        <span className={cn('relative z-1 shrink-0', !current && 'hidden group-hover/row:inline-flex')}>{attention}</span>
      )}
      {trailing.map((cell, i) => (
        <span
          key={i}
          role="gridcell"
          className={cn(
            'flex shrink-0 items-center justify-end text-xs tabular-nums',
            lifted ? 'text-muted-foreground' : 'text-subtle-foreground group-hover/row:text-muted-foreground',
          )}
          style={{ width: trailingColumns[i] }}
        >
          {cell}
        </span>
      ))}
      {persistentActions && <span className="relative z-1 flex shrink-0 items-center">{persistentActions}</span>}
    </div>
  );
}
