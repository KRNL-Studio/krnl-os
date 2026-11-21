export const RUNNER_UPDATE_REQUIRED = 'Update this device’s kit to start runs.';

/** How long an agent goes unseen before the Agents page folds it under Idle (KOB-3). */
export const IDLE_DAYS = 7;
const IDLE_MS = IDLE_DAYS * 24 * 60 * 60_000;

type Seen = {
  member: { _id: string; _creationTime: number; agent?: { hostId?: string } };
  status?: { lastSeen: number };
};

/** When an agent was last about: its own last check-in, or for a named agent that of the device agent it runs as,
 *  and at least when it was made, so a new agent is never idle. */
export function lastAbout<T extends Seen>(m: T, agents: T[]): number {
  const hostId = m.member.agent?.hostId;
  const host = hostId ? agents.find((h) => h.member._id === hostId) : undefined;
  return Math.max(m.status?.lastSeen ?? 0, host?.status?.lastSeen ?? 0, m.member._creationTime);
}

/** The agents about in the last IDLE_DAYS, and the rest, each in the order given. */
export function foldIdle<T extends Seen>(agents: T[], now: number): { active: T[]; idle: T[] } {
  const active: T[] = [];
  const idle: T[] = [];
  for (const m of agents) (now - lastAbout(m, agents) > IDLE_MS ? idle : active).push(m);
  return { active, idle };
}
