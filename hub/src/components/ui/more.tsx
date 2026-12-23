import { useState } from 'react';
import { Ellipsis } from 'lucide-react';
import { Hint } from '@/components/Hint';
import { Button } from '@/components/ui/button';
import { MenuPopup, MenuSheet, useMenuAsSheet, type MenuItemSpec } from '@/components/ui/context-menu';
import { DropdownMenu, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';

/** The "⋯" on its own, for a place that is not a page header. It is in a file of its own because the sidebar and a project's cover start
 *  with it, and the header's filters and pickers (toolbar.tsx) come with a page. */
export function More({
  items,
  label = 'More actions',
  className,
}: {
  items: MenuItemSpec[];
  label?: string;
  className?: string;
}) {
  const asSheet = useMenuAsSheet(items);
  const [sheet, setSheet] = useState(false);
  const trigger = (
    <Button
      variant="ghost"
      size="icon-sm"
      aria-label={label}
      className={className}
      onClick={asSheet ? () => setSheet(true) : undefined}
    >
      <Ellipsis aria-hidden />
    </Button>
  );
  if (asSheet)
    return (
      <>
        <Hint label={label}>{trigger}</Hint>
        <MenuSheet items={items} open={sheet} onOpenChange={setSheet} />
      </>
    );
  return (
    <DropdownMenu>
      <Hint label={label}>
        <DropdownMenuTrigger render={trigger} />
      </Hint>
      <MenuPopup items={items} />
    </DropdownMenu>
  );
}
