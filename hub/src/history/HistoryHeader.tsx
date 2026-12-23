import { PageBar } from '@/components/PageBar';
import { lazy, Suspense, type ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { ChevronDown, List, MessageSquare, Network, Terminal, Upload } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { MenuPopup, type MenuItemSpec } from '@/components/ui/context-menu';
import { FilterChips, Toolbar, type ActiveFilter, type FilterField } from '@/components/ui/toolbar';
import { Hint } from '@/components/Hint';
import { PageHeading } from '@/shell/PageBody';
import { TEXT, type ImportSource } from './model';

const ImportDialog = lazy(() => import('./import/ImportDialog').then((m) => ({ default: m.ImportDialog })));

export type HistoryView = 'list' | 'map';

const IMPORT_ITEMS = (pick: (s: ImportSource) => void): MenuItemSpec[] => [
  { id: 'claude.ai', label: 'claude.ai', icon: MessageSquare, onSelect: () => pick('claude.ai') },
  { id: 'chatgpt', label: 'ChatGPT', icon: MessageSquare, onSelect: () => pick('chatgpt') },
  { id: 'claude-code', label: 'Claude Code', icon: Terminal, onSelect: () => pick('claude-code') },
];

/** Import as a ghost button with its menu: claude.ai, ChatGPT, Claude Code (spec 7, History). */
function ImportMenu({ onPick }: { onPick: (s: ImportSource) => void }) {
  return (
    <DropdownMenu>
      <Hint label="Import history">
        <DropdownMenuTrigger render={<Button variant="ghost" size="sm" aria-label="Import" data-slot="toolbar-action" />}>
          <Upload aria-hidden />
          <span className="max-md:hidden">Import</span>
          <ChevronDown aria-hidden className="text-faint-foreground max-md:hidden" />
        </DropdownMenuTrigger>
      </Hint>
      <MenuPopup items={IMPORT_ITEMS(onPick)} width="sm" />
    </DropdownMenu>
  );
}

/**
 * History's header, the same over the list and the map: Filter (Project, Kind, Outcome, Topic, and the text you
 * search for), Display where the view has something to show, the List and Map switch, and Import. `bare` keeps only
 * the switch, for an empty history whose Empty already offers the import.
 */
export function HistoryHeader({
  view,
  base,
  filters,
  onFilters,
  fields,
  display,
  importing,
  onImport,
  bare,
}: {
  view: HistoryView;
  base: string;
  filters: ActiveFilter[];
  onFilters: (f: ActiveFilter[]) => void;
  fields: FilterField[];
  display?: ReactNode;
  importing: ImportSource | null;
  onImport: (s: ImportSource | null) => void;
  bare?: boolean;
}) {
  const navigate = useNavigate();
  const { search } = useLocation();
  const go = (v: HistoryView) => {
    const p = new URLSearchParams(search);
    p.delete('s');
    const q = p.toString();
    void navigate(`${v === 'map' ? `${base}/map` : `${base}/sessions`}${q ? `?${q}` : ''}`);
  };
  return (
    <>
      <PageBar up={{ label: 'History', to: base }}>
        <Toolbar<HistoryView>
          filter={bare ? undefined : { fields, value: filters, onChange: onFilters, text: TEXT }}
          display={bare ? undefined : display}
          view={{
            'value': view,
            'onValueChange': go,
            'aria-label': 'History view',
            'iconOnly': true,
            'items': [
              { value: 'list', label: 'List', icon: List },
              { value: 'map', label: 'Map', icon: Network },
            ],
          }}
          action={bare ? undefined : <ImportMenu onPick={onImport} />}
        />
      </PageBar>
      <PageHeading
        title={view === 'map' ? 'Map' : 'Sessions'}
        chips={filters.length && !bare ? <FilterChips fields={fields} value={filters} onChange={onFilters} text={TEXT} /> : undefined}
      />
      {importing && (
        <Suspense fallback={null}>
          <ImportDialog source={importing} onSourceChange={onImport} base={base} />
        </Suspense>
      )}
    </>
  );
}
