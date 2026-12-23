// Who the @ menu offers, and how a typed name finds them (KOB-36). Kept apart from the Composer so
// the rule can be tested without the UI.

import { aiName } from '@/lib/aiName';

export type Candidate = { id: string; name: string; kind: 'human' | 'agent'; avatarUrl?: string };

/** An agent is named `agent@device`, like claude-code@rog. What comes before the @ is its own name. */
export function agentOwnName(name: string) {
  const at = name.indexOf('@');
  return at > 0 ? name.slice(0, at) : name;
}

/** What a menu calls someone. An AI's device stands on the line under its name, so it is not in the name as well. */
export const menuName = (c: Candidate) => (c.kind === 'agent' ? agentOwnName(aiName(c.name)) : c.name);

/** The device an agent runs on: what comes after the @, if anything does. */
export function agentDevice(name: string) {
  const at = name.indexOf('@');
  return at > 0 && at < name.length - 1 ? name.slice(at + 1) : undefined;
}

const words = (s: string) => s.split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** An agent matches what was typed only on its own name: the name starts with it, or one of the
 *  name's words does ("code" finds claude-code). The device is never searched, because devices are
 *  named after people (rohans-macbook-air): "@Rohan" is a person, and one wrong Enter on an agent
 *  starts a run on someone's machine. */
export function agentMatches(name: string, typed: string) {
  const q = typed.toLowerCase();
  const own = agentOwnName(name).toLowerCase();
  return own.startsWith(q) || words(own).some((w) => w.startsWith(q));
}

/** What the menu shows for what was typed after the @: people first, agents in their own section.
 *  Agents have more room than people because a team's agents often share a name across devices
 *  and the device is the only way to tell them apart in the list. */
export const PICKER_LIMITS = { people: 6, agents: 8 };

export function matchMentions(everyone: Candidate[], typed: string) {
  const q = typed.toLowerCase();
  return {
    people: everyone.filter((c) => c.kind === 'human' && c.name.toLowerCase().includes(q)).slice(0, PICKER_LIMITS.people),
    agents: everyone.filter((c) => c.kind === 'agent' && agentMatches(c.name, q)).slice(0, PICKER_LIMITS.agents),
  };
}
