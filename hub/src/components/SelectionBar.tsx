import { useEffect, useEffectEvent, useLayoutEffect, useRef, type ReactNode } from 'react';
import { MoreHorizontal, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Hint } from '@/components/Hint';
import { MenuItems, isMenuItem, type MenuItem, type MenuItemSpec } from '@/components/ui/context-menu';
import { useIsMobile } from '@/hooks/use-mobile';
import { insideOverlay, modalOpen, typingIn } from '@/lib/keys';
import { cn } from '@/lib/utils';
import './selection-bar.css';

/** On a phone the bar shows this many actions and puts the rest in a "⋯" (spec 3.2). */
export const PHONE_ACTIONS = 3;

export type SelectionBarProps = {
  count: number;
  /** What the checked things are, for screen readers: "Selected issues". */
  label: string;
  /**
   * The bar's actions as data: ghost sm buttons with Hints, and on a phone the first three with the rest in a "⋯".
   * Separators and group labels only matter in that overflow menu.
   */
  actions?: MenuItemSpec[];
  /** Actions that need more than a button (a picker): shown after `actions`, as they are. */
  children?: ReactNode;
  onClear: () => void;
};

/**
 * The bulk selection bar (docs/design/kernel-ui-spec.md 3.2). It floats over the bottom of its list while rows are
 * checked, so the rows never move: a 40 px bar on the popover ground, radius 8, the float shadow, bottom centre 16 px
 * above the panel edge. "3 selected", then ghost sm actions with Hints, then a 28 px close. Esc clears.
 * The list's own box is its anchor, so give it a position.
 */
export function SelectionBar({ count, label, actions = [], children, onClear }: SelectionBarProps) {
  const ref = useRef<HTMLDivElement>(null);
  const mobile = useIsMobile();
  const clear = useEffectEvent(() => onClear());

  // Toasts sit above the bar (selection-bar.css), so they need its height.
  useLayoutEffect(() => {
    const bar = ref.current;
    if (!bar) return;
    const measure = () => document.body.style.setProperty('--selection-bar-h', `${bar.offsetHeight}px`);
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(bar);
    return () => {
      observer?.disconnect();
      document.body.style.removeProperty('--selection-bar-h');
    };
  }, []);

  // Esc clears the selection, unless it is closing a menu or dialog, or editing text.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || typingIn(e.target) || insideOverlay(e.target) || modalOpen()) return;
      e.preventDefault();
      clear();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  const items = actions.filter(isMenuItem);
  const shown = mobile ? items.slice(0, PHONE_ACTIONS) : items;
  const rest = mobile ? overflow(actions, PHONE_ACTIONS) : [];

  return (
    // Marked so a toast rises above it: on a phone the bar sits at the foot of the screen, where toasts show.
    <div ref={ref} className="selection-bar" role="toolbar" aria-label={label} data-slot="selection-bar" data-toast-clear>
      <span className="selection-count tabular-nums" aria-live="polite">
        {count.toLocaleString('en-IN')} selected
      </span>
      <div className="selection-actions">
        {shown.map((a) => (
          <ActionButton key={a.id} action={a} mobile={mobile} />
        ))}
        {children}
        {rest.length > 0 && (
          <DropdownMenu>
            <DropdownMenuTrigger render={<Button size="icon-sm" variant="ghost" aria-label="More actions" />}>
              <MoreHorizontal aria-hidden />
            </DropdownMenuTrigger>
            <DropdownMenuContent side="top" align="end" width="sm">
              <MenuItems items={rest} width="sm" />
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
      <Hint label="Clear selection" side="top">
        <Button size="icon-sm" variant="ghost" className="selection-clear" aria-label="Clear selection" onClick={onClear}>
          <X aria-hidden />
        </Button>
      </Hint>
    </div>
  );
}

/** The actions past the first `keep` real items, keeping their separators and group labels. */
export function overflow(actions: MenuItemSpec[], keep: number): MenuItemSpec[] {
  let seen = 0;
  const out: MenuItemSpec[] = [];
  for (const a of actions) {
    if (isMenuItem(a)) {
      seen += 1;
      if (seen > keep) out.push(a);
    } else if (seen >= keep) out.push(a);
  }
  return out;
}

function ActionButton({ action, mobile }: { action: MenuItem; mobile: boolean }) {
  const Icon = action.icon;
  // A phone has room for the count, three actions, the "⋯" and Clear only as icons.
  if (mobile && Icon)
    return (
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label={action.label}
        disabled={action.disabled}
        className={cn(action.danger && 'text-danger-fg hover:text-danger-fg')}
        onClick={() => action.onSelect?.()}
      >
        <Icon aria-hidden />
      </Button>
    );
  const button = (
    <Button
      size="sm"
      variant="ghost"
      disabled={action.disabled}
      className={cn(action.danger && 'text-danger-fg hover:text-danger-fg')}
      onClick={() => action.onSelect?.()}
    >
      {Icon && <Icon aria-hidden />}
      {action.label}
    </Button>
  );
  if (mobile || !action.shortcut) return button;
  return (
    <Hint label={action.label} shortcut={action.shortcut} side="top">
      {button}
    </Hint>
  );
}

/**
 * The bar for a list on a page that scrolls as a whole, such as Settings (KOB-147). It sits after the list, kept in
 * view at the bottom while the list runs past the screen, and takes its own room, so it never covers the last row.
 */
export function SelectionDock(props: SelectionBarProps) {
  return (
    <div className="selection-dock">
      <SelectionBar {...props} />
    </div>
  );
}

/**
 * A row's tick box (KOB-52), the system Checkbox: shown on hover or once any row is ticked; Shift ticks a range.
 * Lists built on ListRow get theirs from the row; this one is for the lists not yet moved to it.
 */
export function SelectCheck({
  checked,
  onCheck,
  className,
  ...named
}: (
  | {
      /** The row's name, for "Select Launch plan". */
      name: string;
      label?: undefined;
    }
  | {
      /** The whole name instead, when the row has no name of its own to say which it is (`rowAction`). */
      label: string;
      name?: undefined;
    }
) & {
  checked: boolean;
  onCheck: (range: boolean) => void;
  className?: string;
}) {
  return (
    <Checkbox
      className={cn('select-check', className)}
      aria-label={named.label ?? `Select ${named.name}`}
      checked={checked}
      // The click (or Space) that ticked it: Shift held ticks every row from the last one ticked.
      onCheckedChange={(_, { event }) => onCheck('shiftKey' in event && event.shiftKey === true)}
    />
  );
}

/**
 * The room a tick box takes, in a row that cannot be ticked (your own, a revoked key, a finished run), so its avatar and
 * name line up with the rows that can. It follows the box's size on a phone too (src/mobile.css).
 */
export function SelectCheckSpace() {
  return <span className="select-check-space block w-4 shrink-0" aria-hidden />;
}
