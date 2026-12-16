import { Fragment, useId, useState, type ReactElement, type ReactNode } from 'react';
import { ContextMenu as ContextMenuPrimitive } from '@base-ui/react/context-menu';
import { Menu as MenuPrimitive } from '@base-ui/react/menu';
import { ArrowLeft, Check, ChevronRight, type LucideIcon } from 'lucide-react';
import {
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  menuMotion,
  menuWidth,
} from '@/components/ui/dropdown-menu';
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet';
import { ShortcutKeys } from '@/components/Hint';
import { useIsMobile } from '@/hooks/use-mobile';
import type { ShortcutId } from '@/lib/shortcuts';
import { cn } from '@/lib/utils';
import './context-menu.css';

/**
 * One menu, written once as data (docs/design/kernel-ui-spec.md 3.10): a row's hover "⋯", its right-click menu and
 * its phone sheet all render the same `MenuItemSpec[]`, so they never drift apart.
 *
 * Look: popover ground, radius 8, the float shadow, 4 px padding; rows 28 px, radius 6, a 16 px icon at text-4 that
 * lifts on the highlighted row, the label in text-1, the shortcut as Kbd on the right and a 14 px check for the chosen
 * item. Group labels are `type-label`. A danger item is --danger-fg. Widths sm 192, md 240, lg 320 only.
 * On a phone, a menu of more than six items opens as a bottom sheet with 52 px rows instead.
 */
export type MenuItemSpec =
  | {
      id: string;
      label: string;
      icon?: LucideIcon;
      shortcut?: ShortcutId;
      danger?: boolean;
      checked?: boolean;
      disabled?: boolean;
      onSelect?: () => void;
      items?: MenuItemSpec[];
    }
  | { separator: true }
  | { group: string };

export type MenuItem = Extract<MenuItemSpec, { id: string }>;

export type MenuWidth = 'sm' | 'md' | 'lg';

export type ContextMenuProps = {
  items: MenuItemSpec[];
  width?: MenuWidth;
  /** The element right click is caught on. */
  children: ReactNode;
  disabled?: boolean;
  /** The element to catch right click on, in place of a `display: contents` wrapper. */
  render?: ReactElement;
};

/** Whether an entry is a real item (not a separator or a group label). */
export function isMenuItem(spec: MenuItemSpec): spec is MenuItem {
  return 'id' in spec;
}

/** On a phone, a menu longer than this opens as a sheet (spec 3.10). */
export const SHEET_AFTER = 6;

/** How many items a menu shows at its top level (separators and group labels do not count). */
export function menuSize(items: MenuItemSpec[]): number {
  return items.filter(isMenuItem).length;
}

/**
 * Separators and labels only where they divide something: none first, none last, never two in a row, and a group
 * label only when an item follows it. So a menu built with conditions never shows a stray rule.
 */
export function tidyMenu(items: MenuItemSpec[]): MenuItemSpec[] {
  const out: MenuItemSpec[] = [];
  for (const spec of items) {
    if (isMenuItem(spec)) {
      out.push(spec);
      continue;
    }
    while (out.length && !isMenuItem(out[out.length - 1])) out.pop();
    if ('separator' in spec && !out.length) continue;
    out.push(spec);
  }
  while (out.length && !isMenuItem(out[out.length - 1])) out.pop();
  return out;
}

type Section = { label?: string; items: MenuItem[] };

/** Splits the flat list at separators and group labels. */
function sections(items: MenuItemSpec[]): Section[] {
  const out: Section[] = [];
  let current: Section = { items: [] };
  for (const spec of tidyMenu(items)) {
    if (isMenuItem(spec)) {
      current.items.push(spec);
      continue;
    }
    if (current.items.length) out.push(current);
    current = { label: 'group' in spec ? spec.group : undefined, items: [] };
  }
  if (current.items.length) out.push(current);
  return out;
}

function ItemBody({ item }: { item: MenuItem }) {
  const Icon = item.icon;
  return (
    <>
      {Icon && <Icon aria-hidden className={cn(item.danger && 'text-danger-fg')} />}
      <span className="min-w-0 flex-1 truncate">{item.label}</span>
      {item.shortcut && (
        <DropdownMenuShortcut className="ml-4 flex shrink-0">
          <ShortcutKeys id={item.shortcut} />
        </DropdownMenuShortcut>
      )}
      {item.checked && <Check aria-hidden className="ml-2 size-3.5 text-foreground" />}
    </>
  );
}

function Items({ items }: { items: MenuItemSpec[] }) {
  return (
    <>
      {sections(items).map((section, i) => {
        const rows = section.items.map((item) =>
          item.items?.length ? (
            <DropdownMenuSub key={item.id}>
              <DropdownMenuSubTrigger disabled={item.disabled} data-danger={item.danger || undefined}>
                <ItemBody item={item} />
              </DropdownMenuSubTrigger>
              {/* A submenu is always sm. Its own w-auto would win over `width`, so the width goes in as a class. */}
              <DropdownMenuSubContent width="sm" className={menuWidth.sm}>
                <Items items={item.items} />
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          ) : (
            <DropdownMenuItem
              key={item.id}
              // A row with a check is one choice of several (a theme): a screen reader hears which is chosen, as in the
              // phone's sheet.
              {...(item.checked === undefined ? {} : { role: 'menuitemradio', 'aria-checked': item.checked })}
              disabled={item.disabled}
              data-danger={item.danger || undefined}
              className={cn(item.danger && 'text-danger-fg data-highlighted:bg-danger-bg focus:bg-danger-bg')}
              onClick={() => item.onSelect?.()}
            >
              <ItemBody item={item} />
            </DropdownMenuItem>
          ),
        );
        return (
          <Fragment key={i}>
            {i > 0 && <DropdownMenuSeparator />}
            {section.label ? (
              <DropdownMenuGroup>
                <DropdownMenuLabel>{section.label}</DropdownMenuLabel>
                {rows}
              </DropdownMenuGroup>
            ) : (
              rows
            )}
          </Fragment>
        );
      })}
    </>
  );
}

/** The items of a menu, from data, for any Base UI menu popup (a DropdownMenuContent, a context menu). */
export function MenuItems({
  items,
}: {
  items: MenuItemSpec[];
  /** Kept for callers; the popup sets the width. */ width?: MenuWidth;
}) {
  return <Items items={items} />;
}

const popupClass =
  'z-(--z-layer) max-h-(--available-height) origin-(--transform-origin) overflow-x-hidden overflow-y-auto rounded-lg bg-popover p-1 text-popover-foreground shadow-float outline-none';

/** The popup a right click opens: anchored at the pointer, the same look as every menu. */
export function ContextMenuPopup({ items, width = 'md' }: { items: MenuItemSpec[]; width?: MenuWidth }) {
  return (
    <ContextMenuPrimitive.Portal>
      <ContextMenuPrimitive.Positioner className="isolate z-(--z-layer) outline-none">
        <ContextMenuPrimitive.Popup
          data-slot="context-menu-content"
          className={cn(popupClass, menuMotion, menuWidth[width])}
        >
          <Items items={items} />
        </ContextMenuPrimitive.Popup>
      </ContextMenuPrimitive.Positioner>
    </ContextMenuPrimitive.Portal>
  );
}

/** The popup a "⋯" button opens: under its trigger, end-aligned so it never runs past the row. */
export function MenuPopup({ items, width = 'md' }: { items: MenuItemSpec[]; width?: MenuWidth }) {
  return (
    <MenuPrimitive.Portal>
      <MenuPrimitive.Positioner className="isolate z-(--z-layer) outline-none" align="end" sideOffset={4}>
        <MenuPrimitive.Popup data-slot="dropdown-menu-content" className={cn(popupClass, menuMotion, menuWidth[width])}>
          <Items items={items} />
        </MenuPrimitive.Popup>
      </MenuPrimitive.Positioner>
    </MenuPrimitive.Portal>
  );
}

/**
 * The phone form of a long menu (spec 3.10): a bottom sheet of 52 px rows. A submenu opens in place, with a back row
 * above its items.
 */
export function MenuSheet({
  items,
  open,
  onOpenChange,
  title = 'Actions',
}: {
  items: MenuItemSpec[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title?: string;
}) {
  const [trail, setTrail] = useState<MenuItem[]>([]);
  const labelId = useId();
  const parent = trail[trail.length - 1];
  const shown = parent?.items ?? items;
  // One left edge: when some rows have an icon, a row without one keeps its place, so its words line up.
  const indent = shown.some((spec) => isMenuItem(spec) && !!spec.icon);
  const close = (v: boolean) => {
    onOpenChange(v);
    if (!v) setTrail([]);
  };
  return (
    <Sheet open={open} onOpenChange={close}>
      <SheetContent
        side="bottom"
        showCloseButton={false}
        nestedScrim
        data-slot="menu-sheet"
        className="menu-sheet gap-0 px-2 pt-2 pb-[calc(8px+env(safe-area-inset-bottom))]"
      >
        <SheetTitle className="sr-only">{parent?.label ?? title}</SheetTitle>
        <div role="menu" aria-label={parent?.label ?? title} className="flex flex-col">
          {parent && (
            <button
              type="button"
              role="menuitem"
              className="menu-sheet-row text-muted-foreground"
              onClick={() => setTrail((t) => t.slice(0, -1))}
            >
              <ArrowLeft aria-hidden className="size-4 text-faint-foreground" />
              <span className="flex-1 truncate text-left">{parent.label}</span>
            </button>
          )}
          {sections(shown).map((section, i) => {
            const rows = section.items.map((item) => {
              const Icon = item.icon;
              return (
                <button
                  key={item.id}
                  type="button"
                  // A row with a check is one choice of several (a theme), so a screen reader hears which is chosen.
                  role={item.checked === undefined ? 'menuitem' : 'menuitemradio'}
                  aria-checked={item.checked}
                  disabled={item.disabled}
                  aria-haspopup={item.items?.length ? 'menu' : undefined}
                  className={cn('menu-sheet-row', item.danger ? 'text-danger-fg' : 'text-foreground')}
                  onClick={() => {
                    if (item.items?.length) return setTrail((t) => [...t, item]);
                    close(false);
                    item.onSelect?.();
                  }}
                >
                  {Icon ? (
                    <Icon
                      aria-hidden
                      className={cn('size-4', item.danger ? 'text-danger-fg' : 'text-faint-foreground')}
                    />
                  ) : (
                    indent && <span aria-hidden data-slot="menu-sheet-indent" className="size-4 shrink-0" />
                  )}
                  <span className="flex-1 truncate text-left">{item.label}</span>
                  {item.checked && <Check aria-hidden className="size-3.5 text-foreground" />}
                  {item.items?.length ? <ChevronRight aria-hidden className="size-4 text-faint-foreground" /> : null}
                </button>
              );
            });
            return (
              <Fragment key={i}>
                {i > 0 && <div role="separator" className="mx-2 my-1 h-px bg-border" />}
                {section.label ? (
                  // A labelled section is a group named by its label, as the desktop menu's is.
                  <div role="group" aria-labelledby={`${labelId}-${i}`} className="flex flex-col">
                    <div id={`${labelId}-${i}`} className="flex h-8 items-center px-3 type-label">
                      {section.label}
                    </div>
                    {rows}
                  </div>
                ) : (
                  rows
                )}
              </Fragment>
            );
          })}
        </div>
      </SheetContent>
    </Sheet>
  );
}

/** Whether this menu opens as a sheet here: on a phone, past six items. */
export function useMenuAsSheet(items: MenuItemSpec[] | undefined) {
  const mobile = useIsMobile();
  return mobile && !!items && menuSize(items) > SHEET_AFTER;
}

/**
 * Right click (or a long press on touch) on `children` opens `items` at the pointer. With no items, or `disabled`,
 * the browser's own menu shows. Rows in a `List` do not need this: the list holds one menu for all its rows.
 */
export function ContextMenu({ items, width = 'md', children, disabled, render }: ContextMenuProps) {
  const [open, setOpen] = useState(false);
  const [sheet, setSheet] = useState(false);
  const asSheet = useMenuAsSheet(items);
  const off = disabled || !menuSize(items);
  return (
    <>
      <ContextMenuPrimitive.Root
        // With nothing to show, the browser keeps its own menu and a long press does nothing.
        disabled={off}
        open={open}
        onOpenChange={(v) => {
          if (v && asSheet) return setSheet(true);
          setOpen(v);
        }}
      >
        <ContextMenuPrimitive.Trigger
          data-slot="context-menu-trigger"
          render={render}
          className={render ? undefined : 'contents'}
        >
          {children}
        </ContextMenuPrimitive.Trigger>
        {!off && <ContextMenuPopup items={items} width={width} />}
      </ContextMenuPrimitive.Root>
      {asSheet && <MenuSheet items={items} open={sheet} onOpenChange={setSheet} />}
    </>
  );
}
