import { mix } from '../../print/ink';
import type { Live } from './live';

export type With = 'me' | 'team' | 'project';

export const WITH = [
  { value: 'me', label: 'Just me' },
  { value: 'team', label: 'My team' },
  { value: 'project', label: 'One project' },
] as const;

/** What each choice means, in the product as it is today. */
export const meaning = ({ projectSharing }: Live): Record<With, string> => ({
  me: 'Your own workspace. Only you and the AIs you connect can see it.',
  team: 'Everybody’s AIs work from the same projects, so nobody briefs an AI twice. Each person’s own AI history stays private to them.',
  project: projectSharing
    ? 'Bring in a client or a friend for one project. They see that and nothing else.'
    : 'On Team, bring in a client or a friend as a guest. They can view the projects you choose, and nothing else.',
});

/** How many prints are on the sheet, and where they sit. `team` and `share` move between 0 and 1. */
export function crowd(width: number, height: number, team: number, share: number, phone: boolean) {
  const open = Math.max(team, share);
  return {
    team,
    share,
    zoom: phone ? mix(1.62, 1.22, open) : mix(height * 0.0037, height * 0.00305, open),
    cell: phone ? 6 : 8,
    middle: phone
      ? ([width * mix(0.5, 0.46, open), height - 225 - 20 * team] as const)
      : ([width * mix(0.72, 0.66, open), height * mix(0.52, 0.45, team)] as const),
  };
}
