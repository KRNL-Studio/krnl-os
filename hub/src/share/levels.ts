import type { AgentsWord, ShareLevel, ShareWord } from '../../shared/api';

/* What the Share window says about a level, and how it reads a name or an address. The levels are the server's own (sharing.rs). */

export const CAN: Record<ShareWord, string> = {
  none: 'No access',
  view: 'Can view',
  comment: 'Can comment',
  edit: 'Can edit',
  custom: 'Mixed access',
};

/** What someone about to be let in can do. */
export const MEANS: Record<ShareLevel, string> = {
  view: 'They can read everything here.',
  comment: 'They can read everything, chat and comment.',
  edit: 'They can read and change everything here.',
};

const ORDER: ShareWord[] = ['none', 'view', 'comment', 'edit'];

/** What `name` loses going from one level to another, to say before it happens. Null when they lose nothing. */
export function loss(name: string, from: ShareWord, to: ShareLevel, agents?: AgentsWord): string | null {
  if (from === 'custom')
    return `${name} has a different level in chat, issues, docs and canvases. This sets all four to ${CAN[to].slice(4)}.`;
  if (ORDER.indexOf(to) >= ORDER.indexOf(from)) return null;
  const starts = to === 'view' && agents === 'start' ? ' They will not be able to start agents either.' : '';
  if (from === 'comment') return `${name} will still be able to read everything here, but not post, comment or review.`;
  return to === 'comment'
    ? `${name} will still be able to post in chat and comment, but not make or change issues, docs and canvases.`
    : `${name} will still be able to read everything here, but not post, comment or change anything.${starts}`;
}

/** What someone loses when a project is no longer shared with them. */
export const stopLoss = (guest: boolean) =>
  guest
    ? 'They lose this project now. If it is the only one shared with them, they leave the workspace, and AIs they connected stop working. What they wrote stays.'
    : 'They lose this project now, and stay in the workspace. What they wrote stays.';

export type Known = { name: string; email?: string };

const fold = (text: string) => text.trim().toLocaleLowerCase();

/** The people a few letters could mean: the start of any of their names, or of their address. */
export function meant<T extends Known>(typed: string, known: readonly T[], most = 4): T[] {
  const text = fold(typed);
  if (!text) return [];
  const starts = (value: string) => value.startsWith(text);
  return known
    .filter(
      ({ name, email }) => starts(fold(name)) || fold(name).split(/\s+/).some(starts) || starts(fold(email ?? '')),
    )
    .slice(0, most);
}

/** What to do with what was typed: an address to share with, or what is wrong with it. */
export function whom<T extends Known>(
  typed: string,
  known: readonly T[],
  here: readonly Known[],
): { email: string } | { problem: string } {
  const text = typed.trim();
  if (!text) return { problem: 'Type a name or an email address.' };
  if (text.includes('@')) return { email: text };
  const all = meant(text, known, Infinity);
  const exact = all.filter(({ name }) => fold(name) === fold(text));
  const [one, two] = exact.length ? exact : all;
  if (one?.email && !two) return { email: one.email };
  if (two) return { problem: `More than one person here is called ${text}. Pick one, or type their email address.` };
  if (here.some(({ name }) => fold(name) === fold(text))) return { problem: `${text} already has this project.` };
  return { problem: `Nobody else here is called ${text}. Type their email address to invite them.` };
}
