import type { ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import type { ShortcutId } from '@/lib/shortcuts';

/**
 * One menu, written once as data (docs/design/kernel-ui-spec.md 3.10): a row's hover "⋯", its right-click menu and
 * its phone sheet all render the same `MenuItemSpec[]`, so they never drift apart.
 *
 * Contract from wave 2.0. Wave 2b owns this file and makes the right-click menu real; until then `ContextMenu`
 * renders its children and no menu.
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

export type MenuWidth = 'sm' | 'md' | 'lg';

export type ContextMenuProps = {
  items: MenuItemSpec[];
  width?: MenuWidth;
  /** The element right click is caught on. */
  children: ReactNode;
  disabled?: boolean;
};

export function ContextMenu({ children }: ContextMenuProps) {
  return <>{children}</>;
}

/** Whether an entry is a real item (not a separator or a group label). */
export function isMenuItem(spec: MenuItemSpec): spec is Extract<MenuItemSpec, { id: string }> {
  return 'id' in spec;
}
