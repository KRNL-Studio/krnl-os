import type { SpaceKind } from '../../shared/api';
import type { MenuItem } from '@/components/ui/context-menu';
import { isMac } from '@/lib/keys';
import { WorkspaceTile } from '@/shell/WorkspaceTile';
import type { HomeAnswers } from './everywhere';
import { homeLabel } from './HomeBadge';
import { HOST_ICON, type HomeChoices } from './HomeSwitcher';
import type { HostType, WorkspaceHome } from './types';

/** Where a home is, to end a sentence with: "Team, on KRNL Cloud". */
export const onHome = (home: WorkspaceHome, mac = isMac) =>
  home.hostType === 'cloud' ? 'KRNL Cloud' : home.hostType === 'vps' ? home.name : mac ? 'this Mac' : 'this computer';

/** Where a workspace is, at the end of its row. A person may have several servers, so one goes by its name. */
export const whereWord = (home: WorkspaceHome | { hostType: 'cloud' }, kind?: SpaceKind) => {
  const where = home.hostType === 'cloud' ? 'Cloud' : homeLabel(home);
  return kind === 'shared' ? `Shared, ${where}` : where;
};

/** Homes that take one row whatever they answer come first, so what follows them stays where it is as the answers come. */
const FIRST: Record<HostType, number> = { cloud: 0, local: 1, vps: 2 };

/**
 * What is in the other homes, as rows of the workspace menu, each place once: the workspaces a home has said it has, and the
 * home itself until then, or when it has none to show. A home that does not answer says so where the others say where they are.
 */
export function otherPlaces(
  { current, homes, statuses, open }: Pick<HomeChoices, 'current' | 'homes' | 'statuses' | 'open'>,
  answers: HomeAnswers,
  kindAt: (address: string) => SpaceKind | undefined = () => undefined,
): MenuItem[] {
  return homes
    .filter((home) => home.id !== current.id)
    .sort((a, b) => FIRST[a.hostType] - FIRST[b.hostType])
    .flatMap((home): MenuItem[] => {
      const workspaces = answers[home.id];
      const away = statuses[home.id] === 'offline';
      // What a home said before it went away is no place to go to now.
      if (workspaces?.length && !away)
        return workspaces.map(({ _id, name, kind }, i) => ({
          // The first takes over the home's own row, so the keyboard stays on it as the answer comes.
          id: i ? `${home.id}:${_id}` : home.id,
          label: name,
          note: whereWord(home, kind ?? kindAt(home.endpointUrl)),
          mark: <WorkspaceTile name={name} className="size-4 text-3xs" />,
          onSelect: () => open(home.id, _id),
        }));
      const where = { cloud: 'Cloud', local: undefined, vps: 'Server' }[home.hostType];
      return [
        {
          id: home.id,
          label: homeLabel(home),
          note: away ? 'Not answering' : where,
          icon: HOST_ICON[home.hostType],
          onSelect: () => open(home.id),
        },
      ];
    });
}
