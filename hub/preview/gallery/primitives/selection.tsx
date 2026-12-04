import { useState } from 'react';
import { Archive, CircleDot, Copy, FolderInput, Pencil, SignalHigh, Trash2, UserRound } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { SelectionBar } from '@/components/SelectionBar';
import { ContextMenu, MenuSheet, type MenuItemSpec } from '@/components/ui/context-menu';
import { Specimen } from '../specimen';
import type { GalleryEntry } from '../entry';

const MENU: MenuItemSpec[] = [
  { group: 'Issue' },
  { id: 'status', label: 'Status', icon: CircleDot, shortcut: 'issue.status', items: [{ id: 'todo', label: 'Todo', checked: true }, { id: 'done', label: 'Done' }] },
  { id: 'priority', label: 'Priority', icon: SignalHigh, shortcut: 'issue.priority' },
  { id: 'assign', label: 'Assign to me', icon: UserRound, shortcut: 'issue.assignMe', checked: true },
  { separator: true },
  { id: 'rename', label: 'Rename', icon: Pencil },
  { id: 'copy', label: 'Copy link', icon: Copy },
  { id: 'archive', label: 'Archive', icon: Archive },
  { separator: true },
  { id: 'delete', label: 'Delete', icon: Trash2, danger: true },
];

function Sheet() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="ghost" size="sm" onClick={() => setOpen(true)}>
        Open as a phone sheet
      </Button>
      <MenuSheet items={MENU} open={open} onOpenChange={setOpen} />
    </>
  );
}

export const contextMenu: GalleryEntry = {
  id: 'context-menu',
  name: 'ContextMenu',
  source: 'components/ui/context-menu.tsx',
  owner: '2b',
  render: () => (
    <div className="flex flex-col">
      <Specimen label="Right click" className="block">
        <ContextMenu items={MENU}>
          <div className="flex h-24 items-center justify-center rounded-lg border border-dashed border-border-strong text-xs text-subtle-foreground">
            Right click or long press here
          </div>
        </ContextMenu>
      </Specimen>
      <Specimen label="Past six on a phone">
        <Sheet />
      </Specimen>
    </div>
  ),
};

const ACTIONS: MenuItemSpec[] = [
  { id: 'status', label: 'Status', icon: CircleDot, shortcut: 'issue.status' },
  { id: 'assign', label: 'Assign', icon: UserRound, shortcut: 'issue.assignMe' },
  { id: 'move', label: 'Move', icon: FolderInput },
  { id: 'archive', label: 'Archive', icon: Archive },
  { id: 'delete', label: 'Delete', icon: Trash2, danger: true },
];

function Selection() {
  const [count, setCount] = useState(3);
  return (
    <div className="relative h-24 overflow-hidden rounded-lg border border-border">
      {count > 0 ? (
        <SelectionBar count={count} label="Selected issues" actions={ACTIONS} onClear={() => setCount(0)} />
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
