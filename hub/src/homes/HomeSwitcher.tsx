import { Fragment, useState, type ReactNode } from 'react';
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
import { cn } from '@/lib/utils';
import { AddHomeDialog } from './AddHomeDialog';
import { homesEnabled } from './connection';
import { switchHome, useDockSwitcher, useHomeList, useHomesContext } from './context';
import { HostBadge, StatusDot } from './HomeBadge';
import { ManageHomesDialog } from './ManageHomesDialog';
import { useHomeStatuses, type HomeStatus } from './status';
import { useOtherHomesWorkspaces } from './everywhere';
import { isRemote, type HostType, type WorkspaceHome } from './types';

/** The name a home goes by in the menus: this machine's own core is "This Mac" or "This computer" (spec 4.2, 6.6). */
export function homeLabel(home: WorkspaceHome, mac = isMac): string {
  if (isRemote(home)) return home.name;
  return mac ? 'This Mac' : 'This computer';
}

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
  add: () => void;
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
  const [adding, setAdding] = useState(false);
  const [managing, setManaging] = useState(false);
  if (!ctx) return null;
  const { env, home: current } = ctx;
  return {
    current,
    homes,
    statuses,
    open: (id: string) => switchHome(ctx.registry, id),
    add: () => setAdding(true),
    manage: () => setManaging(true),
    dialogs: (
      <>
        <AddHomeDialog
          open={adding}
          onOpenChange={setAdding}
          registry={ctx.registry}
          env={env}
          onAdded={(h) => switchHome(ctx.registry, h.id)}
        />
        <ManageHomesDialog
          open={managing}
          onOpenChange={setManaging}
          registry={ctx.registry}
          env={env}
          statuses={statuses}
        />
      </>
    ),
  };
}

const NO_HOMES: readonly WorkspaceHome[] = [];
// useHomeList needs a registry to subscribe to; with none it reads an empty one.
const EMPTY_REGISTRY = {
  list: () => NO_HOMES,
  subscribe: () => () => {},
} as unknown as Parameters<typeof useHomeList>[0];

/** A workspace's initial in a menu row: the sidebar's tile at 16 px (spec 2.5). The colour stays out of the chrome. */
function WorkspaceInitial({ name }: { name: string }) {
  return (
    <span
      aria-hidden
      className="flex size-4 shrink-0 items-center justify-center rounded-xs bg-fill-selected text-3xs font-semibold text-foreground"
    >
      {name.slice(0, 1).toUpperCase()}
    </span>
  );
}

/**
 * The other homes, as items in the workspace menu (spec 4.2): each remote home with its host icon and whether it
 * answers, and the way to add or manage them. The open home's workspaces are listed by the caller above.
 */
export function OtherHomeItems({
  choices,
  open,
}: {
  choices: NonNullable<ReturnType<typeof useHomeChoices>>;
  open: boolean;
}) {
  const ctx = useHomesContext()!;
  const others = choices.homes.filter((h) => h.id !== choices.current.id);
  // Each other home is asked for its workspaces when the menu opens. One that answers is a group of its workspaces,
  // each opening that home at that workspace; one that does not (offline, signed out, slow) is a single row.
  const answered = useOtherHomesWorkspaces(choices.homes, choices.current, ctx.env, open);
  const listed = new Map(answered.map((a) => [a.home.id, a.workspaces]));
  const quiet = others.filter((h) => !listed.has(h.id));
  return (
    <>
      {others
        .filter((h) => listed.has(h.id))
        .map((h) => {
          const Icon = HOST_ICON[h.hostType];
          return (
            // A hairline after each home's group, so every home reads as its own block (spec 3.10).
            <Fragment key={h.id}>
              <DropdownMenuGroup data-home-workspaces={h.id}>
                <DropdownMenuLabel className="flex items-center gap-2">
                  <Icon data-host={h.hostType} className="size-3.5 shrink-0" aria-hidden />
                  <span className="min-w-0 truncate">{homeLabel(h)}</span>
                </DropdownMenuLabel>
                {listed.get(h.id)!.map((w) => (
                  <DropdownMenuItem key={w._id} onClick={() => switchHome(ctx.registry, h.id, w._id)}>
                    <WorkspaceInitial name={w.name} />
                    <span className="min-w-0 flex-1 truncate">{w.name}</span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuGroup>
              <DropdownMenuSeparator />
            </Fragment>
          );
        })}
      {quiet.length > 0 && (
        <DropdownMenuGroup>
          <DropdownMenuLabel>Other homes</DropdownMenuLabel>
          {quiet.map((h) => {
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
      {quiet.length > 0 && <DropdownMenuSeparator />}
      <DropdownMenuItem onClick={choices.add}>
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
              aria-label={`Home: ${current.name}. Switch home`}
              className={cn(
                'h-7 w-full min-w-0 justify-start gap-2 border-0 px-2 text-left font-normal max-md:h-11',
                className,
              )}
            />
          }
        >
          <StatusDot status={status} />
          <span className="truncate font-medium text-foreground">{current.name}</span>
          <HostBadge hostType={current.hostType} />
          <ChevronsUpDown className="ml-auto size-3.5 shrink-0 text-faint-foreground" aria-hidden />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" width="md">
          <DropdownMenuGroup>
            <DropdownMenuLabel>Homes</DropdownMenuLabel>
            {homes.map((h) => (
              <DropdownMenuItem key={h.id} data-home={h.id} onClick={() => choices.open(h.id)}>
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
          <DropdownMenuItem onClick={choices.add}>
            <Plus aria-hidden /> Add remote home (VPS / Cloud)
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
