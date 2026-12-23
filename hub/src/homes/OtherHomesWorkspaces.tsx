import { DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel } from '@/components/ui/dropdown-menu';
import { MenuWords } from '@/components/ui/context-menu';
import { useSpaces } from '@/spaces/context';
import { kindWord } from '@/spaces/words';
import { homesEnabled } from './connection';
import { switchHome, useHomeList, useHomesContext } from './context';
import { useOtherHomesWorkspaces } from './everywhere';
import { homeLabel, HostBadge } from './HomeBadge';

/**
 * In the sidebar's workspace menu, under the open home's own workspaces: every other connected home's, under that
 * home's name and where it runs. Choosing one opens its home at that workspace. Only in the desktop app's own window.
 */
export function OtherHomesWorkspaces({ open }: { open: boolean }) {
  const ctx = useHomesContext();
  if (!ctx || !homesEnabled()) return null;
  return <Others ctx={ctx} open={open} />;
}

function Others({ ctx, open }: { ctx: NonNullable<ReturnType<typeof useHomesContext>>; open: boolean }) {
  const homes = useHomeList(ctx.registry);
  const others = useOtherHomesWorkspaces(homes, ctx.home, ctx.env, open);
  const spaces = useSpaces().others;
  if (!others.length) return null;
  return (
    <>
      {others.map(({ home, workspaces }) => (
        <DropdownMenuGroup key={home.id} data-home-workspaces={home.id}>
          <DropdownMenuLabel className="flex items-center gap-2">
            <span className="truncate">{homeLabel(home)}</span>
            <HostBadge hostType={home.hostType} label={homeLabel(home)} />
          </DropdownMenuLabel>
          {workspaces.map((w) => (
            <DropdownMenuItem key={w._id} onClick={() => switchHome(ctx.registry, home.id, w._id)}>
              <span className="size-4 rounded" style={{ background: w.color }} aria-hidden />
              <MenuWords
                label={w.name}
                note={kindWord(w.kind ?? spaces.find((s) => s.address === home.endpointUrl)?.kind)}
              />
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
      ))}
    </>
  );
}
