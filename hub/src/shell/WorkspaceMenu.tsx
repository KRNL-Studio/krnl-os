import { useState, type ReactElement } from 'react';
import { useNavigate } from 'react-router';
import { useQuery } from 'convex/react';
import { ArrowRightLeft, Check, ExternalLink, KeyRound, Plus, UserPlus } from 'lucide-react';
import { api } from '../../shared/api';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { MenuItems, MenuSheet, MenuWords, tidyMenu, type MenuItemSpec } from '@/components/ui/context-menu';
import { useIsMobile } from '@/hooks/use-mobile';
import { homeLabel, OtherHomeItems, useHomeChoices } from '@/homes/HomeSwitcher';
import { OtherHomesWorkspaces } from '@/homes/OtherHomesWorkspaces';
import { CLOUD_DASHBOARD } from '@/homes/cloud';
import { canMove, whyNotMove } from '@/homes/move';
import { linkTo, useSpaces } from '@/spaces/context';
import { useGoTo } from '@/spaces/go';
import { inOrder, kindWord } from '@/spaces/words';
import { isRemote } from '@/homes/types';
import { useLocality } from './locality';
import { isAdmin, useShellActions, type WorkspaceData } from './workspace';
import { WorkspaceTile } from './WorkspaceTile';

/** Codes are a workspace's own. KRNL Cloud asks people by email. */
export const JOIN_ON_CLOUD = 'KRNL Cloud invites people by email.';

/**
 * The workspace menu: the workspaces and what each is, with a check on this one; in the desktop window, the homes (this machine's,
 * then each remote home with its host icon), in place of a separate home switcher; "Create a workspace"; and, hosted only, "Join
 * with a code" and "Invite people". What this workspace cannot do stays in the menu, greyed out, and says why. A KRNL Cloud
 * workspace is made on KRNL Cloud, so there "Create a workspace" opens it.
 *
 * On a phone it opens as a bottom sheet of rows large enough to touch. The desktop window keeps the popup at any width, for the
 * homes and their workspaces it lists. `trigger` is the button that opens it, and says what it looks like.
 */
export function WorkspaceMenu({
  data,
  trigger,
  children,
  onOpenChange,
}: {
  data: WorkspaceData;
  trigger: ReactElement;
  children: React.ReactNode;
  onOpenChange?: (open: boolean) => void;
}) {
  const mine = useQuery(api.workspaces.mine) ?? [];
  const navigate = useNavigate();
  const local = useLocality() === 'local';
  const homes = useHomeChoices();
  const { invite } = useShellActions();
  const [open, setOpen] = useState(false);
  const [sheet, setSheet] = useState(false);
  const asSheet = useIsMobile() && !homes;
  const base = `/w/${data.workspace._id}`;
  // On KRNL Cloud each of the person's other spaces is at an address of its own. The homes list the ones the desktop app has.
  const { others, kind } = useSpaces();
  const away = others.filter((o) => o.address && !homes?.homes.some((h) => h.endpointUrl === o.address));
  const goTo = useGoTo();
  const spaces = [
    ...mine.map(({ _id: id, name }) => {
      const here = id === data.workspace._id;
      return { id, label: name, here, kind: here ? kind : others.find((o) => o.id === id)?.kind, onSelect: () => void navigate(`/w/${id}`) };
    }),
    ...away.map((o) => ({ id: o.id, label: o.name, here: false, kind: o.kind, onSelect: () => goTo(linkTo(o)) })),
  ]
    .sort(inOrder)
    .map(({ kind, here: checked, ...space }) => ({ ...space, checked, note: kindWord(kind) }));
  const cloud = !!data.cloudPlan;
  const make: MenuItemSpec[] = [
    cloud
      ? { id: 'create', label: 'Create a workspace', note: 'KRNL Cloud', icon: ExternalLink, onSelect: () => goTo(CLOUD_DASHBOARD) }
      : { id: 'create', label: 'Create a workspace', icon: Plus, onSelect: () => void navigate('/welcome') },
  ];
  if (homes && isAdmin(data) && canMove(homes.current))
    make.push({
      id: 'move',
      label: isRemote(homes.current) ? 'Bring this home back…' : 'Move this workspace to…',
      icon: ArrowRightLeft,
      why: whyNotMove(homes.current, homes.homes),
      onSelect: () => void navigate(`${base}/settings/data#move`),
    });
  // Only its own person opens a workspace on this computer.
  const people: MenuItemSpec[] = local
    ? []
    : [
        {
          id: 'join',
          label: 'Join with a code',
          icon: KeyRound,
          why: cloud ? JOIN_ON_CLOUD : undefined,
          onSelect: () => void navigate('/join'),
        },
        ...(data.me.role === 'guest'
          ? []
          : [{ id: 'invite', label: 'Invite people', icon: UserPlus, why: isAdmin(data) ? undefined : 'Ask an admin to invite them.', onSelect: invite }]),
      ];
  const items: MenuItemSpec[] = tidyMenu([
    { group: 'Workspaces' },
    ...spaces,
    ...make,
    { separator: true },
    ...people,
  ]);
  return (
    <>
      <DropdownMenu
        open={open}
        onOpenChange={(v) => {
          if (v && asSheet) return setSheet(true);
          setOpen(v);
          onOpenChange?.(v);
        }}
      >
        <DropdownMenuTrigger render={trigger} aria-label={`Workspace: ${data.workspace.name}. Switch workspace`}>
          {children}
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" width="lg">
          <DropdownMenuGroup>
            <DropdownMenuLabel>{homes ? homeLabel(homes.current) : 'Workspaces'}</DropdownMenuLabel>
            {spaces.map((s) => (
              <DropdownMenuItem key={s.id} onClick={s.onSelect}>
                <WorkspaceTile name={s.label} className="size-4 text-3xs" />
                <MenuWords {...s} />
                {s.checked && <Check aria-label="Open now" />}
              </DropdownMenuItem>
            ))}
            <MenuItems items={make} />
          </DropdownMenuGroup>
          {/* Every other connected home's workspaces, each opening its home at that workspace. */}
          <OtherHomesWorkspaces open={open} />
          {homes && (
            <>
              <DropdownMenuSeparator />
              <OtherHomeItems choices={homes} />
            </>
          )}
          {people.length > 0 && <DropdownMenuSeparator />}
          <MenuItems items={people} />
        </DropdownMenuContent>
      </DropdownMenu>
      {asSheet && <MenuSheet title="Workspaces" items={items} open={sheet} onOpenChange={setSheet} />}
      {homes?.dialogs}
    </>
  );
}
