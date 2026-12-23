import { aiName, aiNameOn } from '@/lib/aiName';
import type { FunctionReturnType } from 'convex/server';
import type { api, Id, PermissionGroup, PermissionSetting } from '../../shared/api';
import type { CloudAi, CloudAis } from '../../shared/spaces';
import { past } from '@/lib/dates';
import { isAgent } from '@/lib/members';
import { agentState, type Member } from './model';

export type Grant = FunctionReturnType<typeof api.mcpOAuth.list>['page'][number] & {
  /** What KRNL Cloud says of one that it keeps. */
  cloud?: CloudAi;
};
type Key = FunctionReturnType<typeof api.keys.list>[number];
type WorkspaceKey = FunctionReturnType<typeof api.keys.workspaceKeys>[number];
type Group = FunctionReturnType<typeof api.permissions.get>['groups'][number];
export type Connection = {
  id: string;
  name: string;
  owner?: string;
  kind: string;
  seen: string;
  doing?: string;
  agent?: Id<'members'>;
  grant?: Id<'mcpGrants'>;
  connectionId?: Id<'mcpGrants'> | Id<'apiKeys'>;
  /** It works in all of the person's spaces. */
  everywhere?: boolean;
  /** It works as the person, and only in the open space. */
  onlyHere?: boolean;
  cloud?: CloudAi;
};

/** The AIs that KRNL Cloud keeps for all of a person's spaces, in the shape of the connections the open space keeps. */
export const fromCloud = ({ ais, here }: Pick<CloudAis, 'ais' | 'here'>, workspaceId: Id<'workspaces'>): Grant[] =>
  ais.map((cloud) => ({
    id: cloud.id as Id<'mcpGrants'>,
    name: cloud.name,
    connected: !cloud.ended,
    revoked: cloud.ended,
    createdAt: cloud.createdAt * 1000,
    everywhere: true,
    off: cloud.off.includes(here) ? [workspaceId] : [],
    workspaceId: null,
    workspaceName: null,
    scope: cloud.scope,
    cloud,
  }));

/** Whether a connection is one for this workspace, on or off. */
export const isFor = (g: Grant, workspaceId?: Id<'workspaces'>) => !!g.everywhere || g.workspaceId === workspaceId;
/** Whether the AI has signed in and works in this workspace now. */
export const worksIn = (g: Grant, workspaceId?: Id<'workspaces'>) =>
  g.connected && !g.revoked && isFor(g, workspaceId) && !g.off?.some((id) => id === workspaceId);

/** What was connected when Connect an AI opened, and how far back the loaded list went. */
export const alreadyHere = (grants: Grant[]) => ({
  ids: new Set(grants.filter((g) => g.connected).map((g) => g.id)),
  oldest: grants.length ? grants[grants.length - 1].createdAt : 0,
});

/**
 * The AI that signed in since then. Agreeing to one is not enough: it is here once it has signed in, even when the person agreed
 * before the dialog opened. The list is newest first, so a page that loads late only adds older ones, which do not count.
 */
export const newlyHere = (grants: Grant[], before: ReturnType<typeof alreadyHere>) =>
  grants.find((g) => g.connected && !before.ids.has(g.id) && g.createdAt >= before.oldest);

/** Grants are personal. Other people's visible agents have an identity, but no grant we can edit. */
export function connections(
  me: Id<'members'>,
  members: Member[],
  grants: Grant[],
  keys: Key[],
  bots: WorkspaceKey[],
  now: number,
  here?: Id<'workspaces'>,
): Connection[] {
  const agents = members.filter(({ member }) => isAgent(member));
  const people = new Map(members.map(({ member }) => [member._id, member.name]));
  const byName = new Map(agents.map((m) => [m.member.name, m]));
  const covered = new Set<string>();
  const activity = (row?: Member, lastUsed?: number) => {
    const seen = Math.max(lastUsed ?? 0, row?.status?.lastSeen ?? 0);
    const active = row && agentState(row, now).online;
    return {
      agent: row?.member._id,
      doing: active && row?.status?.doing ? aiName(row.status.doing) : undefined,
      seen: seen ? 'Last here ' + past(seen, now) : 'No check-in yet',
    };
  };
  const rows: Connection[] = [];
  for (const g of grants) {
    if (!g.connected) continue;
    const agent = g.agent ? byName.get(g.agent) : undefined;
    if (agent) covered.add(agent.member._id);
    const used = g.cloud?.usedAt;
    rows.push({
      id: g.id,
      name: aiNameOn(g.name),
      grant: g.id,
      connectionId: g.id,
      owner: people.get(me),
      kind: g.agent ? 'Agent · ' + aiNameOn(g.agent) : 'Personal connection',
      everywhere: g.everywhere,
      onlyHere: !g.everywhere && !g.agent,
      cloud: g.cloud,
      ...activity(agent),
      ...(!agent?.status && { seen: used ? 'Last here ' + past(used * 1000, now) : 'Connected ' + past(g.createdAt, now) }),
      ...(g.off?.some((id) => id === here) && { seen: 'Switched off here' }),
    });
  }
  const devices = new Map([...keys, ...bots].map((k) => [k._id, k]));
  for (const row of agents) {
    const { member } = row;
    if (covered.has(member._id)) continue;
    const key = member.agent?.keyId && devices.get(member.agent.keyId);
    const live = key && !key.revoked && (!('expiresAt' in key) || key.expiresAt > now);
    const owner = member.agent?.createdBy;
    rows.push({
      id: member._id,
      name: aiNameOn(member.name),
      owner: owner && people.get(owner),
      kind: row.workspaceKey ? 'Workspace key' : member.agent?.hostId ? 'Named agent' : 'Agent',
      connectionId: live && owner === me && !member.agent?.hostId ? key._id : undefined,
      ...activity(row, key ? key.lastUsedAt : undefined),
    });
  }
  return rows;
}

export const details: Record<PermissionGroup, string> = {
  issues: 'Make, change and close them',
  docs: 'Write and edit pages',
  chat: 'Send messages',
  databases: 'Add and change rows',
  boards: 'Draw and move things',
  pages: 'Build small apps in here',
  handoffs: 'Pass work to another AI',
  workspace: 'Change names and settings',
  agents: 'Ask another AI to help',
  delete: 'Remove things for good',
};

/** "a, b and c". */
export function listed(parts: string[], join: 'and' | 'or') {
  return parts.length < 2 ? parts.join('') : parts.slice(0, -1).join(', ') + ' ' + join + ' ' + parts[parts.length - 1];
}
/** Which of the person's spaces an AI works in, as a sentence. */
export function whereItWorks(name: string, places: readonly { name: string; on: boolean }[]) {
  const [on, off] = [true, false].map((is) => places.filter((p) => p.on === is).map((p) => p.name));
  if (!off.length) return `${name} works in all your spaces.`;
  if (!on.length) return `${name} is switched off in all your spaces.`;
  if (places.length > 4) return `${name} works in ${on.length} of your ${places.length} spaces.`;
  return `${name} works in ${listed(on, 'and')}, and not in ${listed(off, 'or')}.`;
}

export function summary(name: string, groups: Group[]) {
  const phrases = (setting: PermissionSetting) => {
    const rows = groups.filter((g) => g.setting === setting);
    const nouns = rows.filter((g) => !['agents', 'delete'].includes(g.group)).map((g) => g.name.toLowerCase());
    const join = setting === 'allow' ? 'and' : 'or';
    const asks = setting === 'ask';
    return listed([
      ...(nouns.length ? [(asks ? 'changes ' : 'change ') + listed(nouns, join)] : []),
      ...(rows.some((g) => g.group === 'agents') ? [asks ? 'starts other AIs' : 'start other AIs'] : []),
      ...(rows.some((g) => g.group === 'delete') ? [asks ? 'deletes things' : 'delete things'] : []),
    ], join);
  };
  const allow = phrases('allow');
  const ask = phrases('ask');
  const off = phrases('off');
  const most = groups.filter((g) => g.setting === 'allow').length > 5;
  if (allow && !ask && !off) return name + ' can make any change its access allows without asking.';
  if (!allow && !ask) return name + ' cannot make changes.';
  return [
    allow && name + (most ? ' can make most changes without asking.' : ' can ' + allow + '.'),
    ask && (allow ? 'It' : name) + ' asks before it ' + ask + '.',
    off && (allow || ask ? 'It' : name) + ' cannot ' + off + '.',
  ]
    .filter(Boolean)
    .join(' ');
}
