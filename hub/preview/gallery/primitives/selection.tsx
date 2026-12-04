import { useState } from 'react';
import { Archive, Pencil, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { SelectionBar } from '@/components/SelectionBar';
import { ContextMenu, type MenuItemSpec } from '@/components/ui/context-menu';
import type { GalleryEntry } from '../entry';

const MENU: MenuItemSpec[] = [
  { id: 'edit', label: 'Rename', icon: Pencil },
  { id: 'archive', label: 'Archive', icon: Archive },
  { separator: true },
  { id: 'delete', label: 'Delete', icon: Trash2, danger: true },
];

export const contextMenu: GalleryEntry = {
  id: 'context-menu',
  name: 'ContextMenu',
  source: 'components/ui/context-menu.tsx',
  owner: '2b',
  stub: true,
  render: () => (
    <ContextMenu items={MENU}>
      <div className="rounded-lg border border-dashed border-border-strong p-4 text-xs text-subtle-foreground">
        Right click here. The menu arrives with wave 2b.
      </div>
    </ContextMenu>
  ),
};

function Selection() {
  const [count, setCount] = useState(3);
  return (
    <div className="relative h-24 overflow-hidden rounded-lg border border-border">
      {count > 0 ? (
        <SelectionBar count={count} label="Selected issues" onClear={() => setCount(0)}>
          <Button variant="ghost" size="sm">
            <Archive aria-hidden /> Archive
          </Button>
        </SelectionBar>
      ) : (
        <Button variant="ghost" size="sm" className="m-4" onClick={() => setCount(3)}>
          Select three
        </Button>
      )}
    </div>
  );
}

export const selectionBar: GalleryEntry = {
  id: 'selection-bar',
  name: 'SelectionBar',
  source: 'components/SelectionBar.tsx',
  owner: '2b',
  render: () => <Selection />,
};
