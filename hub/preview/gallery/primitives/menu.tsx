import { Archive, ChevronDown, Pencil, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Kbd } from '@/components/ui/kbd';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import type { GalleryEntry } from '../entry';
import { Specimen } from '../specimen';

export const menu: GalleryEntry = {
  id: 'menu',
  name: 'Menu',
  source: 'components/ui/dropdown-menu.tsx',
  owner: 'wave 1',
  render: () => (
    <Specimen label="md, 240">
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button variant="secondary" size="sm" />}>
          Actions <ChevronDown aria-hidden />
        </DropdownMenuTrigger>
        <DropdownMenuContent width="md">
          <DropdownMenuGroup>
            <DropdownMenuLabel>Issue</DropdownMenuLabel>
            <DropdownMenuItem>
              <Pencil aria-hidden /> Rename <Kbd className="ml-auto">R</Kbd>
            </DropdownMenuItem>
            <DropdownMenuItem>
              <Archive aria-hidden /> Archive
            </DropdownMenuItem>
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive">
            <Trash2 aria-hidden /> Delete
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </Specimen>
  ),
};
