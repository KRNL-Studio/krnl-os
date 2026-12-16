import { formatDistanceToNowStrict } from 'date-fns';
import type { FunctionReturnType } from 'convex/server';
import type { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import type { AgentGlyphState } from '@/components/texture/AgentGlyph';

export type Member = FunctionReturnType<typeof api.members.list>[number];
export type Run = FunctionReturnType<typeof api.runs.list>[number];
export type Archived = FunctionReturnType<typeof api.agents.archived>[number];
export type Session = FunctionReturnType<typeof api.liveSessions.mine>[number];
export type Availability = FunctionReturnType<typeof api.runLimits.availability>;

/** Every list on the Agents page leads with one 24 px cell (an avatar, a glyph or an icon), so all titles share one
 *  edge. */
export const LEAD = ['24px'];

/** An agent counts as online while it checked in within the last three minutes. */
export const ONLINE_MS = 3 * 60_000;

export function agentState(m: Member, now: number) {
  const s = m.status;
  const online = !!s && now - s.lastSeen < ONLINE_MS;
  return {
    label: online
      ? s.doing || 'Online'
      : s
        ? `Seen ${formatDistanceToNowStrict(s.lastSeen, { addSuffix: true })}`
        : 'Never connected',
    online,
    summonable: !!s?.runner,
  };
}

/** "runs as claude-code@rog": the device agent a named agent works through. A guest is not shown device agents they
 *  were not let into, so a missing one is left unsaid for them, not called removed. */
export function runsAs(agents: Member[], hostId: Id<'members'>, guest: boolean): string | null {
  const host = agents.find((h) => h.member._id === hostId);
  return host ? `runs as ${host.member.name}` : guest ? null : 'runs as a removed agent';
}

/** Why nobody can be started from the header's Start a run, or null when someone can. */
export function whyNoRun(agents: Member[], availability: Availability | undefined, now: number): string | null {
  if (!availability) return 'Checking run access';
  const startable = agents.filter((m) => agentState(m, now).summonable);
  const access = (m: Member) => availability.find((a) => a.agentId === m.member._id)?.access;
  if (startable.some((m) => access(m)?.allowed)) return null;
  if (!agents.length) return 'Connect a device first';
  if (!startable.length) return 'No device has its runner on';
  return startable.map((m) => access(m)?.reason).find(Boolean) ?? 'You cannot start runs on these agents';
}

export const isLive = (run: Run['run']) => run.status === 'queued' || run.status === 'running';

/** The page's run sections, each in the order the list query gives (newest first). */
export function runSections(runs: Run[]) {
  return {
    running: runs.filter((r) => r.run.status === 'running'),
    queue: runs.filter((r) => r.run.status === 'queued'),
    recent: runs.filter((r) => !isLive(r.run)),
  };
}

/** The cell glyph for a run (spec 5.7 a): moving while it runs, still once it ends, red when it failed. */
export function glyphOf(status: Run['run']['status']): AgentGlyphState {
  if (status === 'running') return 'running';
  if (status === 'failed') return 'failed';
  return 'done';
}

/** What a run was asked, without the fixed words a run queued before requests were kept apart has in front. */
export function askOf(run: Run['run']): string {
  const ask = run.preamble === undefined ? run.prompt.split('\n\n').slice(1).join('\n\n').trim() : run.prompt;
  return (ask || run.prompt).replace(/\s+/g, ' ').trim();
}

/** The last thing a running run printed: the step it is on, as one line. */
export function stepOf(run: Run['run']): string | undefined {
  const line = run.tail
    ?.split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .pop();
  return line || undefined;
}

/** How long, as a short mono fact on the page's minute clock: <1m, 12m, 1h 04m, 3d. */
export function elapsed(ms: number): string {
  const m = Math.floor(Math.max(0, ms) / 60_000);
  if (m < 1) return '<1m';
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${String(m % 60).padStart(2, '0')}m`;
  return `${Math.floor(h / 24)}d`;
}

export type Device = { keyId: Id<'apiKeys'>; name: string; hosts: Member[]; status: NonNullable<Member['status']> };

/** Devices with a runner: one per key, from its own agents (claude-code@rog, codex@rog), not the named agents they
 *  host. */
export function devicesOf(agents: Member[]): Device[] {
  const byKey = new Map<Id<'apiKeys'>, Member[]>();
  for (const m of agents) {
    const keyId = m.member.agent?.keyId;
    if (!keyId || m.member.agent?.hostId || !m.status?.runner) continue;
    byKey.set(keyId, [...(byKey.get(keyId) ?? []), m]);
  }
  return [...byKey].map(([keyId, hosts]) => {
    const status = hosts.map((h) => h.status!).sort((a, b) => b.lastSeen - a.lastSeen)[0];
    return { keyId, hosts, status, name: status.device ?? hosts[0].member.name.split('@').pop()! };
  });
}

/** How long "Updating" shows after Update is pressed, if the device never reports the new kit. */
export const UPDATE_WAIT_MS = 10 * 60_000;

/** Where a device's agent kit stands against the newest one published. */
export function kitState(s: Device['status'], latest: string | null, now: number, required: string) {
  const needsUpdate = s.doing === required;
  const behind = needsUpdate || (!!s.kit && !!latest && s.kit !== latest);
  const updating = behind && !!s.updateRequestedAt && now - s.updateRequestedAt < UPDATE_WAIT_MS;
  const word =
    !s.kit && !needsUpdate
      ? null
      : updating
        ? 'Updating'
        : behind
          ? 'Update available'
          : latest || needsUpdate
            ? 'Up to date'
            : null;
  return { needsUpdate, behind, updating, word };
}

type Waiting = { n: { kind: string; preview?: string | null; title: string }; older?: boolean };

/**
 * The questions that wait on you: open, not snoozed (the inbox list leaves those out) and not moved to Older, as
 * the server's waitingCount counts them for the orange Inbox count. A question that has gone quiet for a week sits
 * under Older in the Inbox and no longer waits.
 */
export const waitingQuestions = <T extends Waiting>(items: T[]): T[] => items.filter((i) => i.n.kind === 'question' && !i.older);

/** The questions that have waited a week with nothing happening: the Inbox lists them under Older, and nothing
 *  else counts them as waiting. */
export const olderQuestions = <T extends Waiting>(items: T[]): T[] => items.filter((i) => i.n.kind === 'question' && !!i.older);

/** The quiet line under "Waiting on you" that says where the older questions went. */
export const olderLine = (n: number) => `${n} older ${n === 1 ? 'question' : 'questions'} in Inbox`;

/** A letter, digit, underscore or hyphen: what a handle is made of. Anything else ends a name. */
const NAME_CHAR = /[\p{L}\p{N}_-]/u;
/** An agent's session after its name ("@claude-code@rog#7f3a"), as chat writes it (convex/messages.ts). */
const SESSION = /^#[a-z0-9]{4,40}(?![\p{L}\p{N}_-])/iu;
/** A handle that names nobody here: name characters, maybe a device after an "@" and a session after a "#", then a
 *  space or the end. Anything else ("@types/react", "@2pm,") is part of what was said, and stays. */
const UNKNOWN = /^@[\p{L}\p{N}_-]+(?:@[\p{L}\p{N}_.-]*[\p{L}\p{N}_-])?(?:#[a-z0-9]{4,40})?(?=\s|$)/iu;

/**
 * What an agent asked, in its own words. A question's preview is the message as written, so it opens with whoever it
 * was put to ("@Verify Owner Which venue?"): those leading names go, longest first so a name with a space in it is
 * taken whole. A name ends at anything that is not a letter, digit, "_" or "-", so "@Bea_bot" is not "@Bea" and
 * "@Bea, can you" is. A name that the sentence goes on to use ("@Verify Owner's call: which venue?") is part of the
 * question: only its "@" goes. A leading "@" that names nobody here now (someone renamed or removed, a session) goes
 * only when it is a whole handle followed by a space or the end; "@types/react 19 breaks the build" is kept as it is.
 * Names later in the question stay. With no words left, the notice's own title stands in.
 */
export function questionText(item: Waiting, names: string[]): string {
  const known = [...new Set(names)].filter(Boolean).sort((a, b) => b.length - a.length);
  let text = (item.n.preview ?? '').trim();
  while (text.startsWith('@')) {
    const name = known.find((k) => text.slice(1, k.length + 1).toLowerCase() === k.toLowerCase() && !NAME_CHAR.test(text.charAt(k.length + 1)));
    if (name) {
      const rest = text.slice(name.length + 1);
      // "@Verify Owner's call": the name belongs to the sentence.
      if (/^['’]\p{L}/u.test(rest)) {
        text = text.slice(1);
        break;
      }
      text = rest.replace(SESSION, '');
    } else {
      const handle = UNKNOWN.exec(text);
      if (!handle) break;
      text = text.slice(handle[0].length);
    }
    text = text.replace(/^[\s,.:;!?]+/, '');
  }
  return /[\p{L}\p{N}]/u.test(text) ? text : item.n.title;
}

/**
 * Where a question was asked, as the server names it in the notice: "Scout mentioned you in Launch" when it was put
 * to you by name, "Scout asked a question in #general" when it was put to the channel (convex/messages.ts, and the
 * core's chat.rs).
 */
export function questionWhere(item: Waiting): string | undefined {
  return / (?:mentioned you|asked a question) in (.+)$/.exec(item.n.title)?.[1];
}
