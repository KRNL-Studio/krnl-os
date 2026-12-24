import { Hint } from '@/components/Hint';
import { Button } from '@/components/ui/button';
import { MenuItems, type MenuItemSpec } from '@/components/ui/context-menu';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { AppsGlyph, DocsGlyph, PlusGlyph } from '@/shell/glyphs';
import { CanvasGlyph, TableGlyph } from './KindIcon';
import type { Start } from './useNew';

const ICON = { page: DocsGlyph, table: TableGlyph, canvas: CanvasGlyph, app: AppsGlyph };

/** New: the four kinds, large, then the other ways in. Where one thing is all there is to make, a press makes it. `small` is its plus
 *  alone, over a list. */
export function NewMenu({ starts, more, busy, small }: { starts: Start[]; more: MenuItemSpec[]; busy: boolean; small?: boolean }) {
  if (!starts.length && !more.length) return null;
  const one = starts.length === 1 && !more.length ? starts[0] : undefined;
  const name = one ? `New ${one.label.toLowerCase()}` : 'New';
  const look = small ? ({ variant: 'ghost', size: 'icon-sm', 'aria-label': name } as const) : ({ variant: 'attention', className: 'new-button' } as const);
  if (one)
    return (
      <Hint label={small ? name : undefined}>
        <Button {...look} disabled={busy} onClick={one.make}>
          <PlusGlyph />
          {!small && name}
        </Button>
      </Hint>
    );
  return (
    <DropdownMenu>
      <Hint label="New page" shortcut="doc.new">
        <DropdownMenuTrigger render={<Button {...look} disabled={busy} />}>
          <PlusGlyph />
          {!small && name}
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
