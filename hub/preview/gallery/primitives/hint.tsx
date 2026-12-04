import { Search } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Kbd } from '@/components/ui/kbd';
import { Hint, ShortcutKeys } from '@/components/Hint';
import type { GalleryEntry } from '../entry';
import { Specimen } from '../specimen';

export const hint: GalleryEntry = {
  id: 'hint',
  name: 'Hint and Kbd',
  source: 'components/Hint.tsx, components/ui/kbd.tsx',
  owner: '2d',
  render: () => (
    <>
      <Specimen label="Kbd">
        <Kbd>⌘</Kbd>
        <Kbd>K</Kbd>
        <Kbd>↵</Kbd>
      </Specimen>
      <Specimen label="chord">
        <ShortcutKeys id="palette.open" />
      </Specimen>
      <Specimen label="sequence">
        <ShortcutKeys id="go.inbox" />
      </Specimen>
      <Specimen label="hover me">
        <Hint label="Search" shortcut="palette.open">
          <Button variant="ghost" size="icon-sm" aria-label="Search">
            <Search aria-hidden />
          </Button>
        </Hint>
      </Specimen>
    </>
  ),
};
