import { useState, type ReactElement } from 'react';
import { useNavigate } from 'react-router';
import { useQuery } from 'convex/react';
import { ExternalLink, KeyRound, Plus, Server, Settings2, UserPlus } from 'lucide-react';
import { api } from '../../shared/api';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { MenuItems, MenuSheet, tidyMenu, type MenuItem } from '@/components/ui/context-menu';
import { useIsMobile } from '@/hooks/use-mobile';
import { useHomeChoices } from '@/homes/HomeSwitcher';
import { useOtherHomesWorkspaces } from '@/homes/everywhere';
import { onHome, otherPlaces, whereWord } from '@/homes/places';
import { CLOUD_DASHBOARD } from '@/homes/cloud';
import { linkTo, useSpaces } from '@/spaces/context';
import { useGoTo } from '@/spaces/go';
import { inOrder, kindWord } from '@/spaces/words';
import { useLocality } from './locality';
import { isAdmin, useShellActions, type WorkspaceData } from './workspace';
import { WorkspaceTile } from './WorkspaceTile';

/** Codes are a workspace's own. KRNL Cloud asks people by email. */
export const JOIN_ON_CLOUD = 'KRNL Cloud invites people by email.';

const NO_HOMES: readonly never[] = [];

/**
 * The workspace menu. This workspace is first, with what it is and where it runs, and the way to invite people to it. Under
 * "Switch to" is every other place the person can go, once each: in the desktop window that is every home's workspaces, with
 * where each runs, and elsewhere the person's other spaces, with what each is. "Add…" holds the ways to get one more, and
 * "Manage homes" is the desktop window's own. What this workspace cannot do stays in the menu, greyed out, and says why. A
 * KRNL Cloud workspace is made on KRNL Cloud, so there "Create a workspace" opens it. Moving a home is in Settings, Your data.
 *
 * On a phone it opens as a bottom sheet of rows large enough to touch. The desktop window keeps the popup at any width.
 * `trigger` is the button that opens it, and says what it looks like.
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
  const [open, setOpen] = useState(false);
  const homes = useHomeChoices(open);
  const { invite } = useShellActions();
  const [sheet, setSheet] = useState(false);
  const asSheet = useIsMobile() && !homes;
  const answers = useOtherHomesWorkspaces(homes?.homes ?? NO_HOMES, homes?.current, homes?.env, open);
  const goTo = useGoTo();
  const { _id: here, name } = data.workspace;
  const cloud = !!data.cloudPlan;

  // On KRNL Cloud each of the person's other spaces is at an address of its own. The homes list the ones the desktop app has.
  const { others, kind } = useSpaces();
  const away = others.filter((o) => o.address && !homes?.homes.some((h) => h.endpointUrl === o.address));
  const is = kindWord(kind);
  const on = homes && onHome(homes.current);
  const switchTo: MenuItem[] = [
    ...mine
      .filter((w) => w._id !== here)
      .map((w) => ({ id: w._id, label: w.name, home: homes?.current, kind: others.find((o) => o.id === w._id)?.kind, onSelect: () => void navigate(`/w/${w._id}`) })),
    ...away.map((o) => ({ id: o.id, label: o.name, home: undefined, kind: o.kind, onSelect: () => goTo(linkTo(o)) })),
  ]
    .sort(inOrder)
    .map(({ kind, home, ...space }) => ({
      ...space,
      mark: <WorkspaceTile name={space.label} className="size-4 text-3xs" />,
      note: homes ? whereWord(home ?? { hostType: 'cloud' }, kind) : kindWord(kind),
    }));
  if (homes) switchTo.push(...otherPlaces(homes, answers, (address) => others.find((o) => o.address === address)?.kind));

  const add: MenuItem[] = [
    cloud
      ? { id: 'create', label: 'Create a workspace', note: 'KRNL Cloud', icon: ExternalLink, onSelect: () => goTo(CLOUD_DASHBOARD) }
      : { id: 'create', label: 'Create a workspace', icon: Plus, onSelect: () => void navigate('/welcome') },
  ];
  if (homes) add.push({ id: 'add-home', label: 'Add a remote home', icon: Server, onSelect: () => homes.add() });
  // Only its own person opens a workspace on this computer.
  if (!local) add.push({ id: 'join', label: 'Join with a code', icon: KeyRound, why: cloud ? JOIN_ON_CLOUD : undefined, onSelect: () => void navigate('/join') });

  const items = tidyMenu([
    {
      id: here,
      label: name,
      about: is && on ? `${is}, on ${on}` : is ?? (on ? `On ${on}` : undefined),
      mark: <WorkspaceTile name={name} className="size-7 rounded-md text-base" />,
      checked: true,
      onSelect: () => void navigate(`/w/${here}`),
    },
    ...(local || data.me.role === 'guest'
      ? []
      : [{ id: 'invite', label: 'Invite people', icon: UserPlus, why: isAdmin(data) ? undefined : 'Ask an admin to invite them.', onSelect: invite }]),
    { group: 'Switch to' },
    ...switchTo,
    { separator: true },
    // On KRNL Cloud a row says where it leads too, and needs the room.
    ...(add.length > 1 ? [{ id: 'add', label: 'Add…', icon: Plus, items: add, width: cloud ? ('lg' as const) : ('md' as const) }] : add),
    ...(homes ? [{ id: 'homes', label: 'Manage homes', icon: Settings2, onSelect: homes.manage }] : []),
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
        <DropdownMenuTrigger render={trigger} aria-label={`Workspace: ${name}. Switch workspace`}>
          {children}
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" width="lg">
          <MenuItems items={items} />
        </DropdownMenuContent>
      </DropdownMenu>
      {asSheet && <MenuSheet title="Workspaces" items={items} open={sheet} onOpenChange={setSheet} />}
      {homes?.dialogs}
    </>
  );
}
