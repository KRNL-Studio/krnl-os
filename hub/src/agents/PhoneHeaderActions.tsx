import { Ellipsis } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { MenuItems, type MenuItemSpec } from '@/components/ui/context-menu';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Toolbar, type ToolbarAction } from '@/components/ui/toolbar';

/** Agents and Connections keep one creation action beside a short menu with 44 px touch targets. */
export function PhoneHeaderActions({ action, more }: { action?: ToolbarAction; more: MenuItemSpec[] }) {
  return (
    <>
      {action && <Toolbar action={action} />}
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button variant="ghost" size="icon-sm" aria-label="More actions" />}>
          <Ellipsis aria-hidden />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" width="md" className="[&_[role=menuitem]]:min-h-11">
          <MenuItems items={more} />
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
}
