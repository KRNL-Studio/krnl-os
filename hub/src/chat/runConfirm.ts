// A mention of an agent starts a run on someone's machine, so a message that does so asks first
// (KOB-36). This is which agents it asks about, and the "Don't ask again for this agent" memory.
import { mentionedIds } from './mentionText';
import type { Candidate } from './mentionPicker';

/** Agents this browser was told not to ask about again. */
export const SKIP_KEY = 'atlas.runConfirm.skip';

type Store = Pick<Storage, 'getItem' | 'setItem'>;

function browserStore(): Store | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function skippedAgents(store: Store | null = browserStore()): Set<string> {
  try {
    const saved: unknown = JSON.parse(store?.getItem(SKIP_KEY) ?? '[]');
    return new Set(Array.isArray(saved) ? saved.filter((id): id is string => typeof id === 'string') : []);
  } catch {
    return new Set();
  }
}

export function skipAgents(ids: string[], store: Store | null = browserStore()) {
  if (!ids.length) return;
  try {
    store?.setItem(SKIP_KEY, JSON.stringify([...new Set([...skippedAgents(store), ...ids])]));
  } catch {
    // Storage is full or blocked: the next send asks again, which is the safe way to fail.
  }
}

/** The agents this message would start a run of, in the order it names them, so they can be
 *  asked about. Left out: ones already addressed before this edit, ones this browser was told
 *  not to ask about, and ones that cannot run (the menu already says so). `body` is the encoded
 *  text the server will receive, so it names exactly the agents the server will see. */
export function agentsToConfirm(
  body: string,
  everyone: Candidate[],
  opts: { already?: Set<string>; skipped?: Set<string>; unavailable?: (id: string) => boolean } = {},
) {
  const agents = new Map(everyone.filter((c) => c.kind === 'agent').map((c) => [c.id, c]));
  const out: Candidate[] = [];
  for (const id of mentionedIds(body)) {
    const agent = agents.get(id);
    if (!agent || opts.already?.has(id) || opts.skipped?.has(id) || opts.unavailable?.(id)) continue;
    out.push(agent);
  }
  return out;
}
