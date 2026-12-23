import { Hint } from '@/components/Hint';
import { Button } from '@/components/ui/button';
import { MenuItems, type MenuItemSpec } from '@/components/ui/context-menu';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { DocsGlyph, PlusGlyph } from '@/shell/glyphs';
import { AppGlyph, CanvasGlyph, TableGlyph } from './KindIcon';
import type { Start } from './useNew';

const ICON = { page: DocsGlyph, table: TableGlyph, canvas: CanvasGlyph, app: AppGlyph };

/** New: the four kinds, large, then the other ways in. `small` is its plus alone, over a list. */
export function NewMenu({ starts, more, busy, small }: { starts: Start[]; more: MenuItemSpec[]; busy: boolean; small?: boolean }) {
  if (!starts.length && !more.length) return null;
  return (
    <DropdownMenu>
      <Hint label="New page" shortcut="doc.new">
        <DropdownMenuTrigger
          render={small ? <Button variant="ghost" size="icon-sm" aria-label="New" disabled={busy} /> : <Button variant="attention" className="new-button" disabled={busy} />}
        >
          <PlusGlyph />
          {!small && 'New'}
        </DropdownMenuTrigger>
      </Hint>
      <DropdownMenuContent align="end" sideOffset={8} width="lg" className="new-menu">
        {starts.map(({ kind, label, hint, make }) => {
          const Icon = ICON[kind];
          return (
            <DropdownMenuItem key={kind} className="new-start" onClick={make}>
              <Icon aria-hidden />
              <b>{label}</b>
              <span>{hint}</span>
            </DropdownMenuItem>
          );
        })}
        {starts.length > 0 && more.length > 0 && <DropdownMenuSeparator />}
        <MenuItems items={more} width="lg" />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The same four where there is nothing yet: a place to begin instead of an empty page. */
export function NewStarts({ starts, busy }: { starts: Start[]; busy: boolean }) {
  return (
    <ul className="new-starts">
      {starts.map(({ kind, label, hint, make }) => {
        const Icon = ICON[kind];
        return (
          <li key={kind}>
            <Button variant="ghost" className="new-start" disabled={busy} onClick={make}>
              <Icon aria-hidden />
              <b>{label}</b>
              <span>{hint}</span>
            </Button>
          </li>
        );
      })}
    </ul>
  );
}
