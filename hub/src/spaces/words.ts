import type { SpaceKind } from '../../shared/api';
import type { SpaceCount, SpaceState } from '../../shared/spaces';

export const KIND: Record<SpaceKind, string> = { personal: 'Personal', team: 'Team', shared: 'Shared with you' };
/** What a space is, in a word. Until the server has said, there is none. */
export const kindWord = (kind?: SpaceKind) => kind && KIND[kind];
const FIRST: Record<SpaceKind, number> = { personal: 0, team: 1, shared: 2 };
/** The order they are listed in: Personal first, then teams, then what is shared with the person, then any that is not known yet. */
export const inOrder = (a: { kind?: SpaceKind }, b: { kind?: SpaceKind }) =>
  (a.kind ? FIRST[a.kind] : 3) - (b.kind ? FIRST[b.kind] : 3);

/** What a space that cannot be asked says of itself, in its row of the Inbox and on Projects. */
export function stateLine(state: Exclude<SpaceState, 'ready' | 'gone'>, count?: SpaceCount | null): string {
  switch (state) {
    case 'asleep': {
      const waiting = count?.waiting ?? 0;
      const unread = count?.unread ?? 0;
      const had = [waiting && `${waiting} waiting on you`, unread && `${unread} new`].filter(Boolean).join(', ');
      return had ? `Asleep, with ${had}` : 'Asleep';
    }
    case 'slow':
      return 'Not answering';
    case 'suspended':
      return 'Paused. Its owner can start it again';
    case 'update':
      return 'Needs an update before it can be shown here';
    case 'off':
      return 'Switched off';
  }
}

/** Why something done in another space did not get through. `sent`: it may have been made all the same. */
export function notDone(name: string, state: Exclude<SpaceState, 'ready'>, sent: boolean): string {
  if (sent) return `${name} did not answer in time, so this may or may not have been done. Open ${name} and check.`;
  switch (state) {
    case 'asleep':
      return `${name} was asleep and is waking up, so this was not sent. Try again in a few seconds.`;
    case 'suspended':
      return `${name} is paused, so this was not sent.`;
    case 'update':
      return `${name} needs an update first, so this was not sent.`;
    case 'gone':
      return `You are no longer in ${name}, so this was not sent.`;
    default:
      return `${name} is not answering, so this was not sent. Try again in a moment.`;
  }
}
