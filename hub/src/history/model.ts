import { format, formatDistanceStrict } from 'date-fns';
import type { ActiveFilter } from '@/lib/filters';
import { isNegated } from '@/lib/filters';

/*
 * History's filters and lines, as pure functions (docs/design/kernel-ui-spec.md 7, History): the header's Filter
 * holds Project, Kind, Outcome and Topic, and its text filter is the search over everything you said.
 */

/** The facets a session can be filtered by. The server takes one value of each. */
export const FACETS = ['project', 'kind', 'outcome', 'topic'] as const;
export type Facet = (typeof FACETS)[number];

/** The text filter's field: typing in Filter offers "Text contains '…'", which searches messages, labels and work. */
export const TEXT = { id: 'text', label: 'Text' } as const;

/** Where history comes from: two account exports read in the browser, and Claude Code through the watcher. */
export type ImportSource = 'claude.ai' | 'chatgpt' | 'claude-code';
export const IMPORT_SOURCES: { value: ImportSource; label: string }[] = [
  { value: 'claude.ai', label: 'claude.ai' },
  { value: 'chatgpt', label: 'ChatGPT' },
  { value: 'claude-code', label: 'Claude Code' },
];

export type FacetArgs = Partial<Record<Facet, string>>;

/** What the server is asked for: each facet set to one value with "is". A negated facet is kept out (see `keeps`). */
export function facetArgs(filters: ActiveFilter[]): FacetArgs {
  const out: FacetArgs = {};
  for (const f of filters) {
    if (!(FACETS as readonly string[]).includes(f.field) || isNegated(f.op) || !f.values[0]) continue;
    out[f.field as Facet] = f.values[0];
  }
  return out;
}

/** The search text, when the text filter holds at least two characters (the server's minimum). */
export function searchText(filters: ActiveFilter[]): string | undefined {
  const q = filters.find((f) => f.field === TEXT.id)?.values[0]?.trim();
  return q && q.length >= 2 ? q : undefined;
}

/** Whether a row passes every facet filter, "is not" included, which the server cannot ask. */
export function keeps(filters: ActiveFilter[], row: Partial<Record<Facet, string | undefined>>): boolean {
  return filters.every((f) => {
    if (!(FACETS as readonly string[]).includes(f.field)) return true;
    const has = f.values.includes(row[f.field as Facet] ?? '');
    return isNegated(f.op) ? !has : has;
  });
}

/** Whether any filter narrows the sessions, so an empty result is "nothing matches", not "no history yet". */
export const narrows = (filters: ActiveFilter[]) => filters.some((f) => f.values.length > 0);

const SOURCE_NAME: Record<string, string> = {
  'claude': 'Claude Code',
  'codex': 'Codex',
  'claude.ai': 'claude.ai',
  'chatgpt': 'ChatGPT',
};

/** A session's source as people name it: "Claude Code", not "claude". */
export const sourceName = (source: string) => SOURCE_NAME[source] ?? source;

/** A session row's second line: project, source, how long. When it ended is the row's trailing cell, and labels
 *  live on the session page. */
export function sessionLine(s: { project: string; source: string; messageCount?: number; automated?: boolean }): string {
  const parts = [s.project, sourceName(s.source)];
  if (s.messageCount !== undefined) parts.push(`${s.messageCount} ${s.messageCount === 1 ? 'message' : 'messages'}`);
  if (s.automated) parts.push('agent run');
  return parts.join(' · ');
}

/** A date the way a list says it: "3 hours ago" within the week, then "12 Nov", then "12 Nov 2025". */
export function when(at: number, now = Date.now()): string {
  const days = (now - at) / 86_400_000;
  if (days < 7) return formatDistanceStrict(at, now, { addSuffix: true });
  return new Date(at).getFullYear() === new Date(now).getFullYear() ? format(at, 'd MMM') : format(at, 'd MMM yyyy');
}

/** A snippet split on the search words, odd parts being the matches, so a row can set them in text-1. A word
 * starts and runs on in any script, not only in ASCII letters as `\b` and `\w` read them. */
export function markParts(text: string, q: string): string[] {
  const terms = q
    .split(/\s+/)
    .filter((t) => t.length > 1)
    .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (!terms.length) return [text];
  const word = '[\\p{L}\\p{M}\\p{N}_]';
  return text.split(new RegExp(`(?<!${word})((?:${terms.join('|')})${word}*)`, 'giu'));
}

/*
 * Filters live in the address, so the list and the map share them and a link keeps them: `project=web` for "is",
 * `project!=web` (the key `project!`) for "is not", `q=` for the text.
 */
export function filtersFromParams(params: URLSearchParams): ActiveFilter[] {
  const out: ActiveFilter[] = [];
  for (const facet of FACETS) {
    const is = params.get(facet);
    const not = params.get(`${facet}!`);
    if (is) out.push({ field: facet, op: 'is', values: [is] });
    else if (not) out.push({ field: facet, op: 'is not', values: [not] });
  }
  const q = params.get('q');
  if (q?.trim()) out.push({ field: TEXT.id, op: 'contains', values: [q] });
  return out;
}

/** The address's search with `filters` in it, every other parameter (the map's selected session) kept. */
export function filtersToParams(params: URLSearchParams, filters: ActiveFilter[]): URLSearchParams {
  const next = new URLSearchParams(params);
  for (const facet of FACETS) {
    next.delete(facet);
    next.delete(`${facet}!`);
  }
  next.delete('q');
  for (const f of filters) {
    const value = f.values[0];
    if (!value) continue;
    if (f.field === TEXT.id) next.set('q', value);
    else if ((FACETS as readonly string[]).includes(f.field)) next.set(isNegated(f.op) ? `${f.field}!` : f.field, value);
  }
  return next;
}

/** A decision or open item's label: "Decision", "Open", "Open · resolved". */
export const itemLabel = (i: { type: 'decision' | 'open'; state?: string }) =>
  `${i.type === 'decision' ? 'Decision' : 'Open'}${i.state ? ` · ${i.state}` : ''}`;

/* The watcher (KOB-57): Claude Code and Codex history arrives from it, so its commands are in the import dialog. It is
 * part of the device kit (public/agent/install.sh needs the kit's ~/.atlas/agent.json), and krnld has none yet. */
export const WATCH_COMMAND = 'sh ~/.atlas/install.sh history';
export const KEY_COMMAND = 'node ~/.atlas/atlas-history.mjs set-typesafe-key';

/** What the watcher said about itself, as one line: nothing until it has reported. */
export function watcherLine(w: { claude: boolean; jev: boolean } | null | undefined): string | undefined {
  if (!w) return undefined;
  if (!w.claude) return 'The watcher is on. It found no Claude Code on that computer, so sessions are not labelled.';
  return w.jev ? 'The watcher is on. Jev checks each session’s labels.' : 'The watcher is on. Your Claude labels each session.';
}

/**
 * What the Claude Code tab asks for, in order (M13). Until the watcher has reported, the computer first needs the
 * device kit, connected by this person: chats go to the history of whoever made the device's key (historyOwner in
 * convex/history.ts), and only an owner or admin can make one. `connect` says so, and `canConnect` whether this
 * person may follow the link to Connect a device. Once it has reported, the command is for another computer.
 */
export function watcherSteps(
  w: { claude: boolean; jev: boolean } | null | undefined,
  admin: boolean,
): { connect?: string; canConnect: boolean; watch?: string } {
  // Not known yet: nothing, rather than steps that may not apply.
  if (w === undefined) return { canConnect: false };
  if (w)
    return {
      canConnect: false,
      watch: 'To bring in the chats from another computer with the device kit, run this there.',
    };
  return {
    connect: admin
      ? 'The history watcher comes with the device kit. First connect the computer you use Claude Code or Codex on, and choose the device kit command there, not krnld, which does not bring history yet:'
      : 'The history watcher comes with the device kit, on a computer you connected yourself: chats go to the history of whoever connected it. Only an owner or admin can connect a computer here.',
    canConnect: admin,
    watch: admin
      ? 'Then run this on that computer. Your chats arrive as you work, with passwords and keys taken out first.'
      : undefined,
  };
}
