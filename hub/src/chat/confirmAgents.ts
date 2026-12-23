// A mention of an agent starts a run on someone's machine, so a message that does so asks first
// (KOB-36), and so does assigning an agent an issue (KOB-66). This is which agents a message asks
// about, and the "Don't ask again for this agent" memory, which the Agents page can undo.
import { useMemo, useSyncExternalStore } from 'react';
import { mentionedIds } from './mentionText';
import type { Candidate } from './mentionPicker';

/** Agents this browser was told not to ask about again. */
export const SKIP_KEY = 'atlas.runConfirm.skip';

type Store = Pick<Storage, 'getItem' | 'setItem'>;

/** Sent in this tab when the list changes; other tabs hear the browser's own storage event. */
const CHANGED = 'atlas:run-confirm-skip';

function browserStore(): Store | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function saved(store: Store | null): string | null {
  try {
    return store?.getItem(SKIP_KEY) ?? null;
  } catch {
    return null;
  }
}

function parse(raw: string | null): Set<string> {
  try {
    const ids: unknown = JSON.parse(raw ?? '[]');
    return new Set(Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : []);
  } catch {
    return new Set();
  }
}

export function skippedAgents(store: Store | null = browserStore()): Set<string> {
  return parse(saved(store));
}

function save(ids: Set<string>, store: Store | null) {
  try {
    store?.setItem(SKIP_KEY, JSON.stringify([...ids]));
  } catch {
    // Storage is full or blocked: the next send asks again, which is the safe way to fail.
  }
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(CHANGED));
}

export function skipAgents(ids: string[], store: Store | null = browserStore()) {
  if (!ids.length) return;
  save(new Set([...skippedAgents(store), ...ids]), store);
}

/** Ask about this agent again before a message or an assignment starts a run of it. */
export function askAgainFor(id: string, store: Store | null = browserStore()) {
  const ids = skippedAgents(store);
  if (!ids.delete(id)) return;
  save(ids, store);
}

function subscribe(onChange: () => void) {
  const onStorage = (e: StorageEvent) => {
    if (e.key === SKIP_KEY || e.key === null) onChange();
  };
  window.addEventListener(CHANGED, onChange);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(CHANGED, onChange);
    window.removeEventListener('storage', onStorage);
  };
}

/** The skipped agents, kept current when this tab or another one changes them. */
export function useSkippedAgents(): Set<string> {
  const raw = useSyncExternalStore(subscribe, () => saved(browserStore()), () => null);
  return useMemo(() => parse(raw), [raw]);
}

/** Whether picking `next` as an issue's assignee should ask first: it is an agent, it is not the
 *  assignee already (keeping it starts nothing), giving it the issue would start a run (one with no
 *  runner, say, only finds it in its inbox, as a person does), and this browser was not told to stop asking. */
export function asksBeforeAssigning(
  next: Candidate | undefined,
  current: string | undefined,
  skipped: Set<string>,
  noRun: (id: string) => boolean = () => false,
) {
  return next?.kind === 'agent' && next.id !== current && !skipped.has(next.id) && !noRun(next.id);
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
