// Leaving a workspace, and being removed from it (KOB-17). Everything that acted for the person stops,
// checked through the paths that use it: the agent API, MCP sign-in, dev mode, pairing and room codes.
// It stays stopped when they are let back in, and what they wrote stays under their name.
import { afterEach, expect, test, vi } from 'vitest';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import * as oauth from './mcpOAuth';
import { sha256 } from './keys';
import { DISCONNECTED } from './runs';
import { setup, signIn } from '../tests/setup';

afterEach(() => vi.unstubAllEnvs());

const APP = 'https://app.example.com';
const RESOURCE = 'https://atlas.test/api/mcp';
const REDIRECT = 'http://127.0.0.1:45678/callback';
const VERIFIER = 'a'.repeat(43);

/* Rohit owns the workspace and his MacBook. Priya is an admin with a laptop of her own; Sam is a member. */
async function world() {
  vi.stubEnv('ATLAS_PUBLIC_URL', 'https://atlas.test');
  const t = setup({ currentRunner: true });
  const owner = await signIn(t, 'Rohit');
  const ws = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  const res = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'ResumeGuru' });
  const admins = await owner.mutation(api.rooms.createCode, { workspaceId: ws, role: 'admin' });
  const priya = await signIn(t, 'Priya');
  await priya.mutation(api.rooms.enter, { code: admins.display });
  const members = await owner.mutation(api.rooms.createCode, { workspaceId: ws });
  const sam = await signIn(t, 'Sam');
  await sam.mutation(api.rooms.enter, { code: members.display });

  const http = async (bearer: string, action: string, args: Record<string, unknown> = {}, agent?: string) => {
    const r = await t.fetch('/api/agent', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${bearer}`, 'content-type': 'application/json' },
      body: JSON.stringify({ agent, action, args }),
    });
    return { status: r.status, ...((await r.json()) as { result?: any; error?: { code: string; message: string } }) };
  };
  const device = async (who: typeof owner, label: string, agent: string) => {
    const { id, key } = await who.mutation(api.keys.create, { workspaceId: ws, label });
    expect((await http(key, 'runner_poll', { device: label, agents: [agent], sealed: true, levels: true }, agent)).status).toBe(200);
    return { id, key };
  };
  const mac = await device(owner, 'mac', 'lead@mac');
  const laptop = await device(priya, 'laptop', 'claude@laptop');

  const list = await owner.query(api.members.list, { workspaceId: ws });
  const id = (name: string) => list.find((m) => m.member.name === name)!.member._id;
  const ids = {
    rohit: id('Rohit'),
    priya: id('Priya'),
    sam: id('Sam'),
    lead: id('lead@mac'),
    claude: id('claude@laptop'),
  };
  const general = (await owner.query(api.workspaces.get, { workspaceId: ws }))!.channels.find(
    (c) => c.projectId === res && c.name === 'general',
  )!._id;

  // A dev mode site, and the frame's call as src/devmode/embed/frame.ts makes it.
  const siteId = await owner.mutation(api.devmode.saveSite, { projectId: res, name: 'ResumeGuru app', origins: [APP] });
  const frame = async (token: string) => {
    const r = await t.fetch('/api/devmode/call', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ origin: APP, action: 'hello', args: {} }),
    });
    return (await r.json()) as { result?: any; error?: { code: string } };
  };

  // An MCP client signed in as someone, as the remote MCP server checks its token (server/handler.ts).
  const invoke = (as: { run: typeof t.run }, fn: unknown, args: Record<string, unknown>) =>
    as.run((ctx) =>
      (fn as { _handler: (ctx: unknown, args: Record<string, unknown>) => Promise<any> })._handler(ctx, args),
    );
  const mcpSignIn = async (who: typeof owner) => {
    const client = await invoke(t, oauth.register, { args: { client_name: 'Test client', redirect_uris: [REDIRECT] } });
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(VERIFIER)));
    const challenge = btoa(String.fromCharCode(...digest))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
    const request = {
      clientId: client.client_id,
      redirectUri: REDIRECT,
      resource: RESOURCE,
      challenge,
      responseType: 'code',
      challengeMethod: 'S256',
      requestedScope: 'write',
    };
    const { code } = await invoke(who, oauth.consent, { ...request, workspaceId: ws, scope: 'write' });
    const tokens = await invoke(t, oauth.exchange, {
      args: {
        grant_type: 'authorization_code',
        client_id: client.client_id,
        code,
        redirect_uri: REDIRECT,
        resource: RESOURCE,
        code_verifier: VERIFIER,
      },
    });
    return {
      live: async () =>
        !!(await invoke(t, oauth.authenticate, { tokenHash: await sha256(tokens.access_token), resource: RESOURCE })),
      refresh: () =>
        invoke(t, oauth.exchange, {
          args: {
            grant_type: 'refresh_token',
            client_id: client.client_id,
            refresh_token: tokens.refresh_token,
            resource: RESOURCE,
          },
        }),
    };
  };
  const runOf = (runId: Id<'runs'>) => t.run(async (ctx: any) => ctx.db.get('runs', runId));
  const queuedFor = (agentId: Id<'members'>) =>
    t.run(async (ctx: any) =>
      ctx.db
        .query('runs')
        .withIndex('by_agentId_and_status', (q: any) => q.eq('agentId', agentId).eq('status', 'queued'))
        .first(),
    );
  return { t, owner, priya, sam, ws, res, http, mac, laptop, ids, general, siteId, frame, mcpSignIn, runOf, queuedFor };
}

test('a sole owner cannot leave, and is told what to do instead', async () => {
  const w = await world();
  await expect(w.owner.mutation(api.members.leave, { workspaceId: w.ws })).rejects.toThrow(
    /Make someone else an owner first/,
  );
  // And nothing changed.
  expect(
    (await w.owner.query(api.members.list, { workspaceId: w.ws })).find((m) => m.member._id === w.ids.rohit)?.member
      .removed,
  ).toBeFalsy();

  // Once there is another owner, the first can go.
  await w.owner.mutation(api.members.setRole, { memberId: w.ids.priya, role: 'owner' });
  await w.owner.mutation(api.members.leave, { workspaceId: w.ws });
  expect((await w.priya.query(api.members.list, { workspaceId: w.ws })).map((m) => m.member.name)).not.toContain(
    'Rohit',
  );
});

test('leaving stops everything that acted for the person, and leaves what they wrote', async () => {
  const w = await world();
  // What Priya leaves behind: a message, a code for a device she has not set up yet, a room code, an MCP
  // client, a dev mode sign-in, a run Rohit asked of her laptop and one she asked of Rohit's MacBook.
  const said = await w.priya.mutation(api.messages.send, {
    channelId: w.general,
    body: 'The launch note is in the doc',
  });
  const { code: pairing } = await w.priya.mutation(api.keys.startPairing, { workspaceId: w.ws, label: 'desktop' });
  const room = await w.priya.mutation(api.rooms.createCode, { workspaceId: w.ws });
  const mcp = await w.mcpSignIn(w.priya);
  const devmode = await w.priya.mutation(api.devmode.connect, { siteId: w.siteId, origin: APP });
  // Each lets the other run on their device.
  const allow = (keyId: Id<'apiKeys'>, memberId: Id<'members'>) =>
    w.t.run(async (ctx: any) =>
      ctx.db.patch('apiKeys', keyId, { runSettings: { allowed: [memberId], dailyLimit: 20, overrides: [] } }),
    );
  await allow(w.laptop.id, w.ids.rohit);
  await allow(w.mac.id, w.ids.priya);
  await w.owner.mutation(api.messages.send, { channelId: w.general, body: `<@${w.ids.claude}> draft the launch note` });
  const onHerLaptop = (await w.queuedFor(w.ids.claude))!;
  expect(onHerLaptop).toMatchObject({ requestedBy: w.ids.rohit, deviceKeyId: w.laptop.id });
  await w.priya.mutation(api.messages.send, { channelId: w.general, body: `<@${w.ids.lead}> check the launch note` });
  const sheAsked = (await w.queuedFor(w.ids.lead))!;
  expect(sheAsked).toMatchObject({ requestedBy: w.ids.priya });

  // All of it works before she goes.
  expect((await w.http(w.laptop.key, 'checkin', { doing: 'drafting' }, 'claude@laptop')).status).toBe(200);
  expect(await mcp.live()).toBe(true);
  expect((await w.frame(devmode)).result).toMatchObject({ me: { name: 'Priya' } });

  await w.priya.mutation(api.members.leave, { workspaceId: w.ws });

  // Her laptop's key, and the agent on it.
  expect(await w.http(w.laptop.key, 'checkin', { doing: 'drafting' }, 'claude@laptop')).toMatchObject({ status: 401 });
  const left = await w.owner.query(api.members.list, { workspaceId: w.ws });
  expect(left.map((m) => m.member.name)).not.toContain('Priya');
  expect(left.map((m) => m.member.name)).not.toContain('claude@laptop');
  // The run waiting for her laptop ends, and Rohit, who asked for it, hears why.
  expect(await w.runOf(onHerLaptop._id)).toMatchObject({ status: 'failed', tail: DISCONNECTED });
  expect((await w.owner.query(api.inbox.list, { workspaceId: w.ws })).map((i) => i.n.title)).toContain(
    'claude@laptop did not start',
  );
  // The run she asked of Rohit's MacBook never starts.
  expect(await w.runOf(sheAsked._id)).toMatchObject({ status: 'failed' });
  expect(
    (await w.http(w.mac.key, 'runner_poll', { device: 'mac', agents: ['lead@mac'], sealed: true, levels: true }, 'lead@mac')).result
      .runs,
  ).toEqual([]);
  // The device she had not set up yet cannot be.
  expect(
    await w.t.mutation(internal.keys.redeemPairing, { code: pairing, device: 'desktop', found: [] }),
  ).toMatchObject({ ok: false });
  // Nobody gets in with the code she made.
  const newcomer = await signIn(w.t, 'Newcomer');
  expect(await newcomer.mutation(api.rooms.enter, { code: room.display })).toMatchObject({ ok: false });
  // Her MCP client is signed out, and cannot sign itself back in.
  expect(await mcp.live()).toBe(false);
  expect(await mcp.refresh()).toHaveProperty('error');
  // Dev mode on the site asks her to connect again.
  expect(await w.frame(devmode)).toEqual({ error: { code: 'unauthorized', message: 'Connect dev mode again' } });
  // She reads nothing of the workspace, and it is not one of hers.
  expect(await w.priya.query(api.members.list, { workspaceId: w.ws })).toEqual([]);
  expect((await w.priya.query(api.workspaces.mine, {})).map((x) => x._id)).not.toContain(w.ws);

  // Rohit's own device carries on, and what Priya wrote is still there, under her name.
  expect((await w.http(w.mac.key, 'checkin', { doing: 'reading' }, 'lead@mac')).status).toBe(200);
  const message = await w.t.run(async (ctx: any) => ctx.db.get('messages', said));
  expect(message).toMatchObject({ authorId: w.ids.priya, body: 'The launch note is in the doc' });
});

test('someone let back in with a room code comes back to none of what they left', async () => {
  const w = await world();
  const mcp = await w.mcpSignIn(w.priya);
  const devmode = await w.priya.mutation(api.devmode.connect, { siteId: w.siteId, origin: APP });
  await w.priya.mutation(api.members.leave, { workspaceId: w.ws });

  const back = await w.owner.mutation(api.rooms.createCode, { workspaceId: w.ws });
  expect(await w.priya.mutation(api.rooms.enter, { code: back.display })).toMatchObject({ ok: true });
  // A member again, with what the new code gives, and none of her old keys or sign-ins.
  expect(
    (await w.owner.query(api.members.list, { workspaceId: w.ws })).find((m) => m.member._id === w.ids.priya)?.member
      .role,
  ).toBe('member');
  expect(await w.http(w.laptop.key, 'checkin', {}, 'claude@laptop')).toMatchObject({ status: 401 });
  expect(await mcp.live()).toBe(false);
  expect(await w.frame(devmode)).toMatchObject({ error: { code: 'unauthorized' } });
});

test('removing someone ends their membership the same way as leaving', async () => {
  const w = await world();
  const mcp = await w.mcpSignIn(w.sam);
  const devmode = await w.sam.mutation(api.devmode.connect, { siteId: w.siteId, origin: APP });
  await w.owner.mutation(api.members.remove, { memberId: w.ids.priya });
  await w.owner.mutation(api.members.remove, { memberId: w.ids.sam });

  expect(await w.http(w.laptop.key, 'checkin', {}, 'claude@laptop')).toMatchObject({ status: 401 });
  expect((await w.owner.query(api.members.list, { workspaceId: w.ws })).map((m) => m.member.name)).toEqual([
    'Rohit',
    'lead@mac',
  ]);
  expect(await mcp.live()).toBe(false);
  expect(await w.frame(devmode)).toMatchObject({ error: { code: 'unauthorized' } });
});
