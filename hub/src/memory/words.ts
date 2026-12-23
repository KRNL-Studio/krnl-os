import type { AboutChange, AboutLine, Decision } from '../../shared/api';
import { aiName } from '@/lib/aiName';
import { timeLeft } from '@/lib/dates';
import { dayWord } from '@/knowledge/items';

/* What the two pages say about a line: who wrote it, when, and how long ago anyone looked. */

/** "Claude via Rohan" is an AI writing for its person, and a name alone is the person. */
function aiOf(by: string): string | undefined {
  const at = by.lastIndexOf(' via ');
  return at < 0 ? undefined : aiName(by.slice(0, at));
}
const whoOf = (by: string) => aiOf(by) ?? 'You';

/** What was written, one fact on each line. The marks of a pasted list go. */
export const linesOf = (text: string) =>
  text
    .split('\n')
    .map((line) => line.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '').trim().replace(/\s+/g, ' '))
    .filter(Boolean);

/** "today", "yesterday", then "on Monday" and "on 3 Dec". */
export function dayOf(at: number, now: number): string {
  const word = dayWord(at, now);
  return /^[A-Z\d]/.test(word) ? `on ${word}` : word;
}

/** Who wrote a line of your own page, who has checked it since, and when. */
export function lineSaid(line: Pick<AboutLine, 'writtenBy' | 'writtenAt' | 'confirmedBy' | 'confirmedAt'>, now: number): string {
  const ai = aiOf(line.writtenBy);
  const wrote = `${ai ?? 'You'} wrote this${ai ? ' for you' : ''} ${dayOf(line.writtenAt, now)}`;
  if (line.confirmedAt <= line.writtenAt) return wrote;
  const checked = aiOf(line.confirmedBy);
  return `${wrote}, and ${checked ?? 'you'} checked it ${dayOf(line.confirmedAt, now)}`;
}

/** For a line that has begun to fade. */
export const uncheckedFor = (confirmedAt: number, now: number) => `Nobody has checked it for ${timeLeft(now, confirmedAt)}`;

/** Somebody else's line, of which only the last check is known. */
export const checkedSaid = (confirmedAt: number, now: number) => `Last checked ${dayOf(confirmedAt, now)}`;

export function changeSaid({ kind, state, by, at }: Pick<AboutChange, 'kind' | 'state' | 'by' | 'at'>, now: number): string {
  if (state === 'declined') return `You said no to ${whoOf(by)}, who suggested this ${dayOf(at, now)}`;
  const did = {
    add: 'wrote this',
    replace: 'changed this',
    remove: 'removed this',
    confirm: 'said this is still true',
    undo: 'took this change back',
  }[kind];
  return `${whoOf(by)} ${did} ${dayOf(at, now)}`;
}

/** What an AI asks to do. */
export function askSaid({ kind, by }: Pick<AboutChange, 'kind' | 'by'>): string {
  const did = { add: 'wants to add', replace: 'wants to change', remove: 'wants to remove', confirm: 'says this is still true', undo: 'wants to take back' }[kind];
  return `${whoOf(by)} ${did}`;
}

/** "a, b and c". */
export const listed = (names: readonly string[]) =>
  names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;

/** Who can read an About me at this moment. It is always on the page. */
export const readersSaid = (workspaces: readonly string[]) =>
  workspaces.length ? `You, your AIs and the members of ${listed(workspaces)} can read this.` : 'Only you and your AIs can read this.';

/** Who decided and when, to begin a line with: "You, on Monday". */
export function decidedSaid({ decidedBy, at }: Pick<Decision, 'decidedBy' | 'at'>, me: string, now: number): string {
  const day = dayWord(at, now);
  return `${decidedBy === me ? 'You' : aiName(decidedBy)}, ${day}`;
}
