import { CircleDot, FileText, Inbox, PanelLeft, SquarePen } from 'lucide-react';
import {
  Command,
  CommandChip,
  CommandFooter,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandLabel,
  CommandList,
  CommandMeta,
  CommandShortcut,
} from '@/components/ui/command';
import type { GalleryEntry } from '../entry';
import { Specimen } from '../specimen';

const box = 'overflow-hidden rounded-lg bg-popover shadow-float';

export const command: GalleryEntry = {
  id: 'command',
  name: 'Command list',
  source: 'components/ui/command.tsx',
  owner: '2f',
  render: () => (
    <>
      <Specimen label="in a popover (default)">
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
      <Specimen label="the command menu (lg)">
        <div className={`${box} flex h-96 w-160 max-w-full flex-col`}>
          <Command size="lg">
            <CommandInput
              placeholder="Search or type a command…"
              aria-label="Search or type a command"
              trail={<CommandChip onRemove={() => {}} removeLabel="Search everywhere">in Launch</CommandChip>}
            />
            <CommandList>
              <CommandGroup heading="Actions">
                <CommandItem value="New issue">
                  <SquarePen />
                  <CommandLabel>New issue</CommandLabel>
                  <CommandMeta>in Launch</CommandMeta>
                  <CommandShortcut shortcut="issue.new" />
                </CommandItem>
                <CommandItem value="New doc">
                  <FileText />
                  <CommandLabel>New doc</CommandLabel>
                  <CommandShortcut shortcut="doc.new" />
                </CommandItem>
                <CommandItem value="Toggle sidebar">
                  <PanelLeft />
                  <CommandLabel>Toggle sidebar</CommandLabel>
                  <CommandShortcut shortcut="sidebar.toggle" />
                </CommandItem>
              </CommandGroup>
              <CommandGroup heading="Go to">
                <CommandItem value="Inbox">
                  <Inbox />
                  <CommandLabel>Inbox</CommandLabel>
                  <CommandShortcut shortcut="go.inbox" />
                </CommandItem>
              </CommandGroup>
            </CommandList>
            <CommandFooter
              hints={[
                { keys: ['↵'], label: 'Open' },
                { keys: ['↑', '↓'], label: 'Move' },
                { keys: ['Esc'], label: 'Close' },
              ]}
            />
          </Command>
        </div>
      </Specimen>
    </>
  ),
};
