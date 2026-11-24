import { useState } from 'react';
import { Check, ChevronsUpDown, Plus, Settings2 } from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { cn } from '@/lib/utils';
import { AddHomeDialog } from './AddHomeDialog';
import { homesEnabled } from './connection';
import { switchHome, useDockSwitcher, useHomeList, useHomesContext } from './context';
import { HostBadge, StatusDot } from './HomeBadge';
import { ManageHomesDialog } from './ManageHomesDialog';
import { useHomeStatuses } from './status';

/**
 * Which home the sidebar shows, above its workspaces: Local, VPS and Cloud homes in one list, each with where
 * it runs and whether it answers. Choosing one opens it in place of the current one; nothing of one home is
 * kept when another opens. Only in the desktop app's own window, so the hosted web app is unchanged.
 *
 * The sidebar's switcher docks there; HomesRoot shows a `floating` one wherever no sidebar is (useDockSwitcher).
 */
export function HomeSwitcher({ className, floating = false }: { className?: string; floating?: boolean }) {
  const ctx = useHomesContext();
  const shown = !!ctx && homesEnabled();
  useDockSwitcher(shown && !floating);
  if (!shown) return null;
  return <Switcher className={className} ctx={ctx} />;
}

function Switcher({ className, ctx }: { className?: string; ctx: NonNullable<ReturnType<typeof useHomesContext>> }) {
  const { registry, env, home: current } = ctx;
  const homes = useHomeList(registry);
  const statuses = useHomeStatuses(homes, env.bridge);
  const [adding, setAdding] = useState(false);
  const [managing, setManaging] = useState(false);
  const status = statuses[current.id] ?? 'checking';

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <button
              type="button"
              data-testid="home-switcher"
              aria-label={`Home: ${current.name}. Switch home`}
              className={cn(
                'flex h-7 w-full min-w-0 items-center gap-2 rounded-md px-1.5 text-left text-sm text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-foreground max-md:h-10',
                className,
              )}
            />
          }
        >
          <StatusDot status={status} />
          <span className="truncate font-medium text-foreground">{current.name}</span>
          <HostBadge hostType={current.hostType} />
          <ChevronsUpDown className="ml-auto size-3.5 shrink-0" aria-hidden />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-72">
          <DropdownMenuGroup>
            <DropdownMenuLabel>Homes</DropdownMenuLabel>
            {homes.map((h) => (
              <DropdownMenuItem key={h.id} data-home={h.id} onClick={() => switchHome(registry, h.id)}>
                <StatusDot status={statuses[h.id] ?? 'checking'} />
                <span className="min-w-0 flex-1 truncate">{h.name}</span>
                <HostBadge hostType={h.hostType} />
                <Check
                  className={cn('size-3.5', h.id === current.id ? 'opacity-100' : 'opacity-0')}
                  aria-label={h.id === current.id ? 'Open now' : undefined}
                />
              </DropdownMenuItem>
            ))}
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={() => setAdding(true)}>
            <Plus aria-hidden /> Add remote home (VPS / Cloud)
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => setManaging(true)}>
            <Settings2 aria-hidden /> Manage homes
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <AddHomeDialog
        open={adding}
        onOpenChange={setAdding}
        registry={registry}
        env={env}
        onAdded={(h) => switchHome(registry, h.id)}
      />
      <ManageHomesDialog open={managing} onOpenChange={setManaging} registry={registry} env={env} statuses={statuses} />
    </>
  );
}
