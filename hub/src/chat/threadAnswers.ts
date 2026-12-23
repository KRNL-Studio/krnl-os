import type { FunctionReturnType } from 'convex/server';
import { homeScopedKey } from '@/homes/scope';
import { aiName } from '@/lib/aiName';
import { keep, readKept } from '@/lib/kept';
import { clock } from '@/lib/dates';
import { ONLINE_MS } from '@/agents/model';
import type { api } from '../../shared/api';

/*
 * A plain reply goes to the AI that spoke last in its thread (thread_answers.rs), and the box says so before it is sent.
 * This holds what the box says, and what this device remembers of each thread: whether its writer made their replies notes
 * for people, and which AIs they have said yes to there, at what reach. It is kept in the home it was chosen in, for the
 * member who chose it.
 */

export type Answer = NonNullable<FunctionReturnType<typeof api.messages.answers>>;
/** Where an AI runs and how far it may go there: what a person says yes to. */
export type Reach = { device?: string; level?: 'chat' | 'edit' };
export type Kept = { off?: true; yes?: Record<string, Reach>; at: number };

/** Threads remembered. The ones left alone longest are forgotten first, and then ask again. */
const MOST = 200;

export const answersKey = (homeId: string, memberId: string) => homeScopedKey(`atlas.threadAnswers.${memberId}`, homeId);

function parse(raw: string | null): Record<string, Kept> {
  try {
    const all: unknown = JSON.parse(raw ?? '{}');
    return all && typeof all === 'object' && !Array.isArray(all) ? (all as Record<string, Kept>) : {};
  } catch {
    return {};
  }
}

export const threadIn = (raw: string | null, rootId: string): Kept | undefined => parse(raw)[rootId];

export function changeThread(key: string, rootId: string, change: Partial<Kept>, now = Date.now()) {
  const all = parse(readKept(key));
  const was = all[rootId];
  const next = { ...was, ...change, yes: { ...was?.yes, ...change.yes }, at: now };
  const rest = Object.entries({ ...all, [rootId]: next }).sort(([, a], [, b]) => b.at - a.at);
  keep(key, JSON.stringify(Object.fromEntries(rest.slice(0, MOST))));
}

/** Whether a yes covers a run now: on the same device, reaching no further. One whose reach is not known is asked about. */
export const covers = (yes: Reach | undefined, now: Reach | undefined): boolean =>
  !!yes?.level && !!now?.level && yes.device === now.device && (yes.level === 'edit' || now.level === 'chat');

/** Whether the AI gets a plain reply at all. The other states start nothing, and nor does the reply. */
export const reaches = (a: Answer) => a.state === 'ready' || a.state === 'open' || a.state === 'inbox';

/** What the box says about a plain reply: who will answer it, or why nobody will. */
export function answerWords(a: Answer, off: boolean, now: number): string {
  const name = aiName(a.name);
  switch (a.state) {
    case 'archived':
      return `${name} is archived, so it will not answer`;
    case 'denied':
      return `You cannot start AIs here, so ${name} will not answer`;
    case 'unseen':
      return `${name} cannot see this channel, so it will not answer`;
    case 'owner':
      return `${name} is on ${a.owner ? `${a.owner}’s` : 'someone else’s'} device, so it will not answer. Tag it to ask ${a.owner ?? 'them'}.`;
  }
  if (off) return 'For people only';
  if (a.state === 'limit') return `${name} will not answer. ${a.reason ?? ''}`.trim();
  if (a.state === 'open') return `${name} hears this in its open session`;
  if (a.state === 'inbox') return `${name} is not running now. It reads this when it next checks in.`;
  if (a.lastSeen !== undefined && now - a.lastSeen > ONLINE_MS)
    return `${a.device ?? 'Its device'} has been away since ${clock(a.lastSeen)}, so ${name} may not answer`;
  return `${name} will answer`;
}
