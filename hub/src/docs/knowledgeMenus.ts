import type { MenuItemSpec } from '@/components/ui/context-menu';

/**
 * The Knowledge header's menus. On a phone the header holds the sidebar button, Filter, the view switch and New, and a
 * "⋯" as well would leave the name about 130 px: there Import goes to the end of the New menu and the "⋯" goes.
 */
export function knowledgeMenus(newItems: MenuItemSpec[], more: MenuItemSpec[], phone: boolean) {
  if (!more.length) return { newItems, more: undefined };
  if (phone) return { newItems: [...newItems, { separator: true } as const, ...more], more: undefined };
  return { newItems, more };
}
