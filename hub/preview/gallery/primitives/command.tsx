import { useState } from 'react';
import { CircleDot, FileText, Inbox, SquarePen } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Command, CommandGroup, CommandInput, CommandItem, CommandLabel, CommandList, CommandMeta } from '@/components/ui/command';
import { Finder, FinderDialog, type FinderRow } from '@/components/ui/finder';
import type { GalleryEntry } from '../entry';
import { Specimen } from '../specimen';

const box = 'overflow-hidden rounded-lg bg-popover shadow-float';

const ROWS: FinderRow[] = [
  { id: 'inbox', label: 'Inbox', note: 'Go', keys: 'go.inbox', icon: <Inbox />, run: () => {} },
  { id: 'issue', label: 'New issue', note: 'Make', keys: 'issue.new', icon: <SquarePen />, run: () => {} },
  { id: 'doc', label: 'New doc', note: 'Make', icon: <FileText />, run: () => {} },
];
function FinderSpecimen() {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState('');
  const rows = ROWS.filter((row) => row.label.toLowerCase().includes(typed.toLowerCase()));
  return (
    <>
      <Button variant="secondary" onClick={() => setOpen(true)}>
        Open
      </Button>
      <FinderDialog open={open} onOpenChange={setOpen} title="Find or do anything">
        <Finder value={typed} onValueChange={setTyped} placeholder="Find or do anything" rows={rows} close={() => setOpen(false)} />
      </FinderDialog>
    </>
  );
}

export const command: GalleryEntry = {
  id: 'command',
  name: 'Command list',
  source: 'components/ui/command.tsx',
  owner: '2f',
  render: () => (
    <>
      <Specimen label="in a popover">
        <div className={`${box} w-60`}>
          <Command>
            <CommandInput placeholder="Find an issue…" aria-label="Find an issue" />
            <CommandList>
              <CommandGroup heading="Open issues">
                <CommandItem value="LAU-1">
                  <CircleDot />
                  <CommandLabel>Venue shortlist</CommandLabel>
                  <CommandMeta className="ml-auto">LAU-1</CommandMeta>
                </CommandItem>
                <CommandItem value="LAU-2">
                  <CircleDot />
                  <CommandLabel>Print the badges</CommandLabel>
                  <CommandMeta className="ml-auto">LAU-2</CommandMeta>
                </CommandItem>
              </CommandGroup>
            </CommandList>
          </Command>
        </div>
      </Specimen>
      <Specimen label="Command K (finder.tsx), which opens over the page">
        <FinderSpecimen />
      </Specimen>
    </>
  ),
};
