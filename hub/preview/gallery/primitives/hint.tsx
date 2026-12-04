import { Copy, Ellipsis, Inbox, ListFilter, PanelLeft, Plus, Search } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Kbd, KbdKeys } from '@/components/ui/kbd';
import { Hint, ShortcutKeys } from '@/components/Hint';
import type { GalleryEntry } from '../entry';
import { Specimen } from '../specimen';

/** Room under a row for a hint held open below its button. */
const ROOM = 'pb-10';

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
        <Kbd>Esc</Kbd>
        <Kbd>Ctrl</Kbd>
      </Specimen>
      <Specimen label="chord, Mac">
        <KbdKeys keys={[['Mod', 'Shift', 'K']]} mac />
      </Specimen>
      <Specimen label="chord, elsewhere">
        <KbdKeys keys={[['Mod', 'Shift', 'K']]} mac={false} />
      </Specimen>
      <Specimen label="sequence">
        <ShortcutKeys id="go.inbox" />
      </Specimen>
      <Specimen label="in a button">
        <Button variant="ghost" size="sm">
          <Plus /> New issue <Kbd>C</Kbd>
        </Button>
        <Button size="sm">
          Send <KbdKeys keys={[['Mod', 'Enter']]} />
        </Button>
      </Specimen>
      <Specimen label="label" className={ROOM}>
        <Hint label="Copy link" align="start" open>
          <Button variant="ghost" size="icon-sm" aria-label="Copy link">
            <Copy />
          </Button>
        </Hint>
      </Specimen>
      <Specimen label="label and key" className={ROOM}>
        <Hint label="New issue" shortcut="issue.new" align="start" open>
          <Button variant="ghost" size="icon-sm" aria-label="New issue">
            <Plus />
          </Button>
        </Hint>
      </Specimen>
      <Specimen label="label and chord" className={ROOM}>
        <Hint label="Toggle sidebar" shortcut="sidebar.toggle" align="start" open>
          <Button variant="ghost" size="icon-sm" aria-label="Toggle sidebar">
            <PanelLeft />
          </Button>
        </Hint>
      </Specimen>
      <Specimen label="label and sequence" className={ROOM}>
        <Hint label="Go to Inbox" shortcut="go.inbox" align="start" open>
          <Button variant="ghost" size="icon-sm" aria-label="Go to Inbox">
            <Inbox />
          </Button>
        </Hint>
      </Specimen>
      <Specimen label="disabled, says why" className={ROOM}>
        <Hint label="Save first, then approve" align="start" open>
          <Button variant="ghost" size="sm" disabled>
            Approve
          </Button>
        </Hint>
      </Specimen>
      <Specimen label="hover the row">
        <Hint label="Search or run a command" shortcut="palette.open">
          <Button variant="ghost" size="icon-sm" aria-label="Search">
            <Search />
          </Button>
        </Hint>
        <Hint label="Filter" shortcut="filter.open">
          <Button variant="ghost" size="icon-sm" aria-label="Filter">
            <ListFilter />
          </Button>
        </Hint>
        <Hint label="New issue" shortcut="issue.new">
          <Button variant="ghost" size="icon-sm" aria-label="New issue">
            <Plus />
          </Button>
        </Hint>
        <Hint label="More">
          <Button variant="ghost" size="icon-sm" aria-label="More">
            <Ellipsis />
          </Button>
        </Hint>
      </Specimen>
    </>
  ),
};
