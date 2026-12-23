import { Suspense, useState, type ReactNode } from 'react';
import { Check, ChevronsUpDown, Cloud, Laptop, Monitor, Plus, Server, Settings2, type LucideIcon } from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Button } from '@/components/ui/button';
import { isMac } from '@/lib/keys';
import { AddHomeDialog, ManageHomesDialog } from '@/lib/lazyPages';
import { cn } from '@/lib/utils';
import type { AddHost } from './AddHomeDialog';
import { useCloudCommands } from './cloudAsk';
import { homesEnabled } from './connection';
import { switchHome, useDockSwitcher, useHomeList, useHomesContext } from './context';
import { homeLabel, HostBadge, StatusDot } from './HomeBadge';
import { useHomeStatuses, type HomeStatus } from './status';
import type { HostType, WorkspaceHome } from './types';

export { homeLabel };

/** One icon per kind of host, for a remote home in the workspace menu. */
export const HOST_ICON: Record<HostType, LucideIcon> = { local: isMac ? Laptop : Monitor, vps: Server, cloud: Cloud };

type Ctx = NonNullable<ReturnType<typeof useHomesContext>>;

/**
 * What a menu needs to offer the homes: the list, whether each answers, and the add and manage dialogs. Null when
 * the page is not the desktop app's own window (the hosted web app has one home and shows none of this).
 */
export function useHomeChoices(): null | {
  current: WorkspaceHome;
  homes: readonly WorkspaceHome[];
  statuses: Record<string, HomeStatus>;
  open: (id: string) => void;
  /** Opens Add Remote Home, with KRNL Cloud chosen when `host` says so. */
  add: (host?: AddHost) => void;
  /** Whether this app can sign in to KRNL Cloud (its keychain says; KRNL Cloud is not asked). */
  cloud: boolean;
  manage: () => void;
  dialogs: ReactNode;
} {
  const ctx = useHomesContext();
  const shown = !!ctx && homesEnabled();
  return useChoices(shown ? ctx : null);
}

function useChoices(ctx: Ctx | null) {
  const registry = ctx?.registry;
  const homes = useHomeList(registry ?? EMPTY_REGISTRY);
  const statuses = useHomeStatuses(ctx ? homes : NO_HOMES, ctx?.env.bridge ?? null);
  // The host the dialog opens on, or false while it is closed. Null until it is first opened: it loads then.
  const [adding, setAdding] = useState<AddHost | false | null>(null);
  const [managing, setManaging] = useState<boolean | null>(null);
  const cloud = useCloudCommands(ctx?.env.bridge ?? null) === true;
  if (!ctx) return null;
  const { env, home: current } = ctx;
  return {
    current,
    homes,
    statuses,
    open: (id: string) => switchHome(ctx.registry, id),
    add: (host?: AddHost) => setAdding(host === 'cloud' ? 'cloud' : 'vps'),
    cloud,
    manage: () => setManaging(true),
    dialogs: (
      <Suspense fallback={null}>
        {adding !== null && (
          <AddHomeDialog
            open={!!adding}
            onOpenChange={(o) => setAdding(o && (adding || 'vps'))}
            host={adding || 'vps'}
            registry={ctx.registry}
            env={env}
            onAdded={(h) => switchHome(ctx.registry, h.id)}
          />
        )}
        {managing !== null && (
          <ManageHomesDialog open={managing} onOpenChange={setManaging} registry={ctx.registry} env={env} statuses={statuses} />
        )}
      </Suspense>
    ),
  };
}

const NO_HOMES: readonly WorkspaceHome[] = [];
// useHomeList needs a registry to subscribe to; with none it reads an empty one.
const EMPTY_REGISTRY = {
  list: () => NO_HOMES,
  subscribe: () => () => {},
} as unknown as Parameters<typeof useHomeList>[0];

/**
 * The other homes, as items in the workspace menu (spec 4.2): each remote home with its host icon and whether it
 * answers, and the way to add or manage them. The open home's workspaces are listed by the caller above.
 */
export function OtherHomeItems({ choices }: { choices: NonNullable<ReturnType<typeof useHomeChoices>> }) {
  const others = choices.homes.filter((h) => h.id !== choices.current.id);
  return (
    <>
      {others.length > 0 && (
        <DropdownMenuGroup>
          <DropdownMenuLabel>Other homes</DropdownMenuLabel>
          {others.map((h) => {
            const Icon = HOST_ICON[h.hostType];
            return (
              <DropdownMenuItem key={h.id} data-home={h.id} onClick={() => choices.open(h.id)}>
                <Icon aria-hidden />
                <span className="min-w-0 flex-1 truncate">{homeLabel(h)}</span>
                <StatusDot status={choices.statuses[h.id] ?? 'checking'} />
              </DropdownMenuItem>
            );
          })}
        </DropdownMenuGroup>
      )}
      <DropdownMenuItem onClick={() => choices.add()}>
        <Plus aria-hidden /> Add a remote home
      </DropdownMenuItem>
      <DropdownMenuItem onClick={choices.manage}>
        <Settings2 aria-hidden /> Manage homes
      </DropdownMenuItem>
    </>
  );
}

/**
 * Which home is open, as its own switcher: Local, VPS and Cloud homes in one list, each with where it runs and
 * whether it answers. Choosing one opens it in place of the current one; nothing of one home is kept when another
 * opens. Only in the desktop app's own window, so the hosted web app is unchanged.
 *
 * Inside a workspace the homes are in the workspace menu instead (Shell.tsx); HomesRoot shows this `floating` one
 * wherever no sidebar is (useDockSwitcher).
 */
export function HomeSwitcher({ className, floating = false }: { className?: string; floating?: boolean }) {
  const ctx = useHomesContext();
  const shown = !!ctx && homesEnabled();
  useDockSwitcher(shown && !floating);
  if (!shown) return null;
  return <Switcher className={className} ctx={ctx} />;
}

function Switcher({ className, ctx }: { className?: string; ctx: Ctx }) {
  const choices = useChoices(ctx)!;
  const { current, homes, statuses } = choices;
  const status = statuses[current.id] ?? 'checking';

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              variant="ghost"
              data-testid="home-switcher"
              aria-label={`Home: ${homeLabel(current)}. Switch home`}
              className={cn('h-7 w-full min-w-0 justify-start gap-2 border-0 px-2 text-left font-normal max-md:h-11', className)}
            />
          }
        >
          <StatusDot status={status} />
          <span className="truncate font-medium text-foreground">{homeLabel(current)}</span>
          <HostBadge hostType={current.hostType} label={homeLabel(current)} />
          <ChevronsUpDown className="ml-auto size-3.5 shrink-0 text-faint-foreground" aria-hidden />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" width="md">
          <DropdownMenuGroup>
            <DropdownMenuLabel>Homes</DropdownMenuLabel>
            {homes.map((h) => (
              <DropdownMenuItem key={h.id} data-home={h.id} onClick={() => choices.open(h.id)}>
                <StatusDot status={statuses[h.id] ?? 'checking'} />
                <span className="min-w-0 flex-1 truncate">{homeLabel(h)}</span>
                <HostBadge hostType={h.hostType} label={homeLabel(h)} />
                <Check
                  className={cn('size-3.5', h.id === current.id ? 'opacity-100' : 'opacity-0')}
                  aria-label={h.id === current.id ? 'Open now' : undefined}
                />
              </DropdownMenuItem>
            ))}
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={() => choices.add()}>
            <Plus aria-hidden /> Add a remote home
          </DropdownMenuItem>
          <DropdownMenuItem onClick={choices.manage}>
            <Settings2 aria-hidden /> Manage homes
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {choices.dialogs}
    </>
  );
}
