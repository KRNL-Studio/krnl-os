import { v } from 'convex/values';
import { mutation, query, type QueryCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { runSettings } from './schema';
import { assertCan, currentMembers, deviceReleaseRuns, fail, foreignRun, heardAt, RUNS_READ, keyAgents, memberOf, releaseKeyOf, requireMember, STALE_RUN_MS } from './lib/access';
import { directoryOf } from './lib/directory';
import { takeVisible } from './lib/scan';
import { accessOut, AGENT_RUNS_DEFAULT, AGENT_RUNS_MAX, agentRunsOn, deviceAccess, deviceFor } from './lib/runPolicy';

/** The device in an agent's name, after the @ (claude-code@rog runs on rog). */
function deviceIn(name: string) {
  const at = name.indexOf('@');
  return at > 0 && at < name.length - 1 ? name.slice(at + 1) : undefined;
}

/** Device policy, and whether a run would start: a mention or an assignment starts one only where a runner
 *  is (lib/agentHooks.ts). Project agents:edit is still checked when a run starts. */
export const availability = query({
  args: { workspaceId: v.id('workspaces'), refreshAt: v.optional(v.number()) },
  returns: v.array(v.object({ agentId: v.id('members'), access: accessOut, runner: v.boolean(), device: v.optional(v.string()) })),
  handler: async (ctx, { workspaceId }) => {
    const me = await memberOf(ctx, workspaceId);
    if (!me) return [];
    // A guest is given only the agents let into their projects (lib/directory.ts), so the answer names no others.
    const sees = await directoryOf(ctx, me);
    const { rows: agents } = await takeVisible(currentMembers(ctx, workspaceId, 'agent'), 500, async (a) => !sees || (await sees(a)));
    const cache = new Map<string, Awaited<ReturnType<typeof deviceAccess>>>();
    const out = [];
    for (const agent of agents) {
      const device = await deviceFor(ctx, agent);
      let access;
      if (device) {
        access = cache.get(device.key._id) ?? await deviceAccess(ctx, device.key, device.owner, me);
        cache.set(device.key._id, access);
      } else {
        access = { allowed: false, reason: `${agent.name} has no connected device with an active human owner. Ask its owner to reconnect it on the Agents page.`, used: 0, usageCapped: false, limit: null, remaining: null };
      }
      const runsOn = agent.agent?.hostId;
      const status = await ctx.db.query('agentStatus').withIndex('by_memberId', (q) => q.eq('memberId', runsOn ?? agent._id)).unique();
      // A named agent runs on its host's device. That is how it is set up, which a guest is not told (KOB-65),
      // even one who still holds workspace-wide access: members.list hides the host from them too.
      const host = runsOn ? (me.role === 'guest' ? null : await ctx.db.get('members', runsOn)) : agent;
      out.push({ agentId: agent._id, access, runner: !!status?.runner, device: host ? deviceIn(host.name) : undefined });
    }
    return out;
  },
});

const holdFields = {
  runId: v.id('runs'), agent: v.string(), startedBy: v.string(), status: v.string(),
  startedAt: v.optional(v.number()), heardAt: v.number(),
  foreign: v.boolean(), // someone else's: it narrows the device
  quiet: v.boolean(), // its runner has not been heard from for 30 minutes
};
const heldOut = v.object({ unreadable: v.boolean(), runs: v.array(v.object(holdFields)) });

async function holdDetails(ctx: QueryCtx, key: Doc<'apiKeys'>, r: Doc<'runs'>, now: number) {
  const quiet = heardAt(r) < now - STALE_RUN_MS;
  const foreign = foreignRun(r, key);
  const agent = await ctx.db.get('members', r.agentId);
  const by = await ctx.db.get('members', r.starterId ?? r.requestedBy);
  return { runId: r._id, agent: agent?.name ?? 'agent', startedBy: by?.name ?? 'someone', status: r.status, startedAt: r.startedAt, heardAt: heardAt(r), foreign, quiet };
}

/** The runs the owner can release, including their own. */
async function heldOn(ctx: QueryCtx, key: Doc<'apiKeys'>) {
  const rows = await deviceReleaseRuns(ctx, key._id, RUNS_READ);
  const now = Date.now();
  const runs = await Promise.all(rows.map((r) => holdDetails(ctx, key, r, now)));
  return { unreadable: rows.length === RUNS_READ, runs };
}

function holdCursor(cursor: string | undefined, me: Doc<'members'>): { time: number; id: string } | undefined {
  if (cursor === undefined) return;
  try {
    if (cursor.length > 1024) throw new Error();
    const [member, time, id] = JSON.parse(cursor) as unknown[];
    if (member === me._id && typeof time === 'number' && Number.isFinite(time) && typeof id === 'string') return { time, id };
  } catch {
    // Invalid or from another member's listing.
  }
  fail('bad_request', 'Invalid held run cursor');
}

/** A workspace's outstanding holds, independent of the number of devices or past runs. */
export const releaseHolds = query({
  args: { workspaceId: v.id('workspaces'), cursor: v.optional(v.string()) },
  returns: v.object({
    runs: v.array(v.object({ ...holdFields, keyId: v.id('apiKeys'), device: v.string(), disconnected: v.boolean() })),
    cursor: v.union(v.string(), v.null()),
  }),
  handler: async (ctx, { workspaceId, cursor }) => {
    const me = await memberOf(ctx, workspaceId);
    if (me?.kind !== 'human') return { runs: [], cursor: null };
    const pos = holdCursor(cursor, me);
    const range = ctx.db.query('runs').withIndex('by_workspaceId_and_outstandingHold', (q) => {
      const holds = q.eq('workspaceId', workspaceId).eq('outstandingHold', true);
      return pos ? holds.gte('_creationTime', pos.time) : holds;
    });
    async function* remaining() {
      for await (const run of range) {
        if (pos && run._creationTime === pos.time && run._id <= pos.id) continue;
        yield run;
      }
    }
    const devices = new Map<Id<'apiKeys'>, Doc<'apiKeys'> | null>();
    let last: Doc<'runs'> | undefined;
    const { rows, truncated } = await takeVisible(remaining(), RUNS_READ, async (run) => {
      last = run;
      const id = releaseKeyOf(run);
      if (!id) return false;
      if (!devices.has(id)) {
        const key = await ctx.db.get('apiKeys', id);
        devices.set(id, key?.workspaceId === workspaceId && key.createdBy === me._id ? key : null);
      }
      return !!devices.get(id);
    }, 500);
    const now = Date.now();
    const runs = await Promise.all(rows.map(async (run) => {
      const key = devices.get(releaseKeyOf(run)!)!;
      return { ...await holdDetails(ctx, key, run, now), keyId: key._id, device: key.label, disconnected: key.revoked };
    }));
    const resume = rows.length === RUNS_READ ? rows[rows.length - 1] : last;
    return { runs, cursor: truncated && resume ? JSON.stringify([me._id, resume._creationTime, resume._id]) : null };
  },
});

/** A device's settings as its owner edits them: every allowed person with a level, those allowed before levels at edit. */
function ownerSettings(key: Doc<'apiKeys'>) {
  const s = key.runSettings ?? { allowed: [], dailyLimit: 20, overrides: [] };
  return {
    ...s,
    agentDailyLimit: s.agentDailyLimit ?? AGENT_RUNS_DEFAULT,
    levels: s.allowed.map((memberId) => s.levels?.find((l) => l.memberId === memberId) ?? { memberId, level: 'edit' as const }),
  };
}

export const devices = query({
  args: { workspaceId: v.id('workspaces'), refreshAt: v.optional(v.number()) },
  returns: v.array(v.object({
    keyId: v.id('apiKeys'), label: v.string(), ownerId: v.id('members'), ownerName: v.string(),
    settings: v.optional(runSettings), access: accessOut, revoked: v.optional(v.boolean()),
    usage: v.array(v.object({ memberId: v.id('members'), access: accessOut })),
    // For the owner only: the runs this device is held to that matter to them (lib/access.ts heldRuns).
    held: v.optional(heldOut),
    // For the owner only: runs this device's agents started in the last 24 hours, against its cap.
    agentRuns: v.optional(v.object({ used: v.number(), limit: v.number() })),
    // For the owner only: the agents on this device, whose level each allowed person has (KOB-11).
    agents: v.optional(v.array(v.object({ agentId: v.id('members'), name: v.string() }))),
  })),
  handler: async (ctx, { workspaceId }) => {
    const me = await memberOf(ctx, workspaceId);
    if (!me) return [];
    // A guest is shown only the devices that run an agent let into their projects (lib/directory.ts).
    const sees = await directoryOf(ctx, me);
    const hostsSeen = async (key: Doc<'apiKeys'>) => {
      if (!sees) return true;
      for await (const agent of keyAgents(ctx, key._id, workspaceId)) if (await sees(agent)) return true;
      return false;
    };
    // Only the owner sees a disconnected key, and only while a run still holds it.
    const owners = new Map<string, Doc<'members'>>();
    const disconnected = new Map<string, Awaited<ReturnType<typeof heldOn>>>();
    const { rows: keys } = await takeVisible(
      ctx.db.query('apiKeys').withIndex('by_workspaceId', (q) => q.eq('workspaceId', workspaceId)).filter((q) => q.or(q.eq(q.field('revoked'), false), q.eq(q.field('createdBy'), me._id))),
      200,
      async (key) => {
        const owner = await ctx.db.get('members', key.createdBy);
        if (!owner || owner.removed || owner.kind !== 'human' || owner.workspaceId !== workspaceId) return false;
        if (key.revoked) {
          if (owner._id !== me._id) return false;
          const held = await heldOn(ctx, key);
          if (!held.runs.length) return false;
          disconnected.set(key._id, held);
        } else if (!(await hostsSeen(key))) return false;
        owners.set(key._id, owner);
        return true;
      },
    );
    const out = [];
    for (const key of keys) {
      const owner = owners.get(key._id)!;
      const own = owner._id === me._id;
      const held = disconnected.get(key._id);
      if (held) {
        out.push({ keyId: key._id, label: key.label, ownerId: owner._id, ownerName: owner.name,
          access: { ...(await deviceAccess(ctx, key, owner, me)), allowed: false, reason: 'This device was disconnected.' },
          usage: [], revoked: true, held });
        continue;
      }
      const usage = [];
      if (own) {
        for (const id of new Set([owner._id, ...(key.runSettings?.allowed ?? [])])) {
          const person = await ctx.db.get('members', id);
          if (!person || person.removed || person.workspaceId !== workspaceId) continue;
          usage.push({ memberId: id, access: await deviceAccess(ctx, key, owner, person) });
        }
      }
      // Never expose the key, its hash, or other people's quotas to a non-owner.
      out.push({ keyId: key._id, label: key.label, ownerId: owner._id, ownerName: owner.name,
        settings: own ? ownerSettings(key) : undefined,
        access: await deviceAccess(ctx, key, owner, me), usage, held: own ? await heldOn(ctx, key) : undefined,
        agentRuns: own ? await agentRunsOn(ctx, key) : undefined,
        agents: own ? (await keyAgents(ctx, key._id, workspaceId).filter((q) => q.eq(q.field('archivedAt'), undefined)).take(200)).map((a) => ({ agentId: a._id, name: a.name })) : undefined });
    }
    return out;
  },
});

export const update = mutation({
  args: { keyId: v.id('apiKeys'), settings: runSettings },
  returns: v.null(),
  handler: async (ctx, { keyId, settings }) => {
    const key = await ctx.db.get('apiKeys', keyId);
    if (!key || key.revoked) fail('not_found', 'That device is no longer connected');
    const me = await requireMember(ctx, key.workspaceId);
    if (me.kind !== 'human' || key.createdBy !== me._id) fail('forbidden', 'Only the person who owns this device can change who starts runs');
    await assertCan(ctx, me, undefined, 'agents', 'edit');
    const validLimit = (n: number) => Number.isSafeInteger(n) && n >= 0;
    if (!validLimit(settings.dailyLimit) || settings.overrides.some((o) => o.limit !== null && !validLimit(o.limit))) {
      fail('bad_request', 'Use a non-negative whole-number daily limit, or unlimited for a person');
    }
    const agentLimit = settings.agentDailyLimit ?? key.runSettings?.agentDailyLimit;
    if (agentLimit !== undefined && (!validLimit(agentLimit) || agentLimit > AGENT_RUNS_MAX)) fail('bad_request', `Give agents a whole-number daily limit from 0 to ${AGENT_RUNS_MAX}`);
    if (settings.allowed.length > 500 || settings.overrides.length > 500 || (settings.push?.length ?? 0) > 500) fail('bad_request', 'Too many people');
    const allowed = [...new Set(settings.allowed)].filter((id) => id !== me._id);
    for (const id of allowed) {
      const person = await ctx.db.get('members', id);
      if (!person || person.removed || person.kind !== 'human' || person.workspaceId !== key.workspaceId) fail('bad_request', 'Pick current people from this workspace');
    }
    if (new Set(settings.overrides.map((o) => o.memberId)).size !== settings.overrides.length || settings.overrides.some((o) => !allowed.includes(o.memberId))) {
      fail('bad_request', 'Set one override per allowed person');
    }
    // Who may message the owner's running sessions. A client that does not send it (an older tab) leaves it as it was.
    const push = settings.push === undefined ? key.runSettings?.push : [...new Set(settings.push)].filter((id) => id !== me._id);
    for (const id of push ?? []) {
      const person = await ctx.db.get('members', id);
      if (!person || person.removed || person.kind !== 'human' || person.workspaceId !== key.workspaceId) fail('bad_request', 'Pick current people from this workspace');
    }
    // Each allowed person's level (KOB-11). Someone given none keeps what they had: edit if they were allowed before
    // levels existed, chat if they are newly allowed. A client that sends no levels (an older tab) changes nobody's.
    const sent = settings.levels ?? [];
    if (sent.length > 500 || new Set(sent.map((l) => l.memberId)).size !== sent.length || sent.some((l) => !allowed.includes(l.memberId))) {
      fail('bad_request', 'Set one level per allowed person');
    }
    const onDevice = new Set((await keyAgents(ctx, keyId, key.workspaceId).take(200)).map((a) => a._id));
    for (const l of sent) {
      const ids = (l.agents ?? []).map((a) => a.agentId);
      if (new Set(ids).size !== ids.length || ids.some((id) => !onDevice.has(id))) fail('bad_request', 'Set levels only for agents on this device');
    }
    const levels = allowed.map((memberId) => sent.find((l) => l.memberId === memberId)
      ?? key.runSettings?.levels?.find((l) => l.memberId === memberId)
      ?? { memberId, level: key.runSettings?.allowed.includes(memberId) ? 'edit' as const : 'chat' as const });
    // A client that does not send the agents' limit (an older tab) leaves it as it was.
    await ctx.db.patch('apiKeys', keyId, {
      runSettings: { ...settings, allowed, levels, ...(agentLimit === undefined ? {} : { agentDailyLimit: agentLimit }), ...(push === undefined ? {} : { push }) },
    });
    return null;
  },
});
