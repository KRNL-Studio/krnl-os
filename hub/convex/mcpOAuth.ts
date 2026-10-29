import { v } from 'convex/values';
import { RateLimiter, HOUR, MINUTE } from '@convex-dev/rate-limiter';
import { components, internal } from './_generated/api';
import { mutation, query, internalMutation, internalQuery } from './_generated/server';
import type { QueryCtx, MutationCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { perms as permsV } from './schema';
import { ALL_EDIT, closingAt, isAdmin, requireMember, requireUser, fail } from './lib/access';
import { callerKey, newSecret, sha256 } from './keys';
import { eachOnce, manyV } from './lib/many';
import { knownScopes, mcpResource, sameResource, validRedirect, verifiedApp } from '../server/mcpConfig';

const scopeV = v.union(v.literal('read'), v.literal('write'));
const requestArgs = {
  clientId: v.string(),
  redirectUri: v.string(),
  resource: v.string(),
  challenge: v.string(),
  responseType: v.string(),
  challengeMethod: v.string(),
  requestedScope: v.optional(v.string()),
};
const text = (args: Record<string, unknown>, key: string) =>
  typeof args[key] === 'string' ? args[key] : '';
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
// Unauthenticated attempts (registration, and code or refresh exchanges that are not yet validated) are
// charged to the caller's address; the `…All` buckets are a generous ceiling over every caller together.
// A validated exchange is also charged to its grant, so a busy connection is limited on its own.
const limiter = new RateLimiter(components.rateLimiter, {
  // A client registers once per connection: twenty at once and sixty an hour is plenty for one address.
  mcpRegister: { kind: 'token bucket', rate: 60, period: HOUR, capacity: 20 },
  mcpRegisterAll: { kind: 'token bucket', rate: 300, period: MINUTE, capacity: 300 },
  mcpExchange: { kind: 'token bucket', rate: 120, period: MINUTE, capacity: 120 },
  mcpExchangeAll: { kind: 'token bucket', rate: 1200, period: MINUTE, capacity: 1200 },
  mcpGrantExchange: { kind: 'token bucket', rate: 120, period: MINUTE, capacity: 120 },
});

type AuthorizationRequest = {
  redirectUri: string;
  resource: string;
  challenge: string;
  responseType: string;
  challengeMethod: string;
  requestedScope?: string;
};
export function requestedScopes(value?: string): Set<string> | null {
  return knownScopes(value);
}
function sameScope(args: Record<string, unknown>, scope: 'read' | 'write'): boolean {
  if (args.scope === undefined) return true;
  if (typeof args.scope !== 'string') return false;
  const requested = requestedScopes(args.scope);
  return requested !== null && (requested.has('write') ? 'write' : 'read') === scope;
}
async function clientFor(ctx: QueryCtx | MutationCtx, clientId: string) {
  return ctx.db
    .query('mcpClients')
    .withIndex('by_clientId', (q) => q.eq('clientId', clientId))
    .unique();
}
/** A client that nobody has approved is a stranger's registration, so it lapses after a day: the connect
 *  screen refuses it, and `expireClient` removes it. Once someone has approved it, it stays. */
const CLIENT_TTL = 24 * 60 * MINUTE;
async function hasGrant(ctx: QueryCtx | MutationCtx, clientId: string) {
  return !!(await ctx.db
    .query('mcpGrants')
    .withIndex('by_clientId', (q) => q.eq('clientId', clientId))
    .first());
}
async function stillOpen(ctx: QueryCtx | MutationCtx, client: Doc<'mcpClients'>) {
  return Date.now() - client.createdAt < CLIENT_TTL || (await hasGrant(ctx, client.clientId));
}
function requestValid(args: AuthorizationRequest, redirects: string[]): boolean {
  return (
    args.responseType === 'code' &&
    args.challengeMethod === 'S256' &&
    /^[A-Za-z0-9_-]{43}$/.test(args.challenge) &&
    redirects.includes(args.redirectUri) &&
    validRedirect(args.redirectUri) &&
    sameResource(args.resource, mcpResource()) &&
    requestedScopes(args.requestedScope) !== null
  );
}

/** Validate before presenting consent. No caller-provided origin can change the audience. */
export const inspect = query({
  args: requestArgs,
  returns: v.union(
    v.null(),
    v.object({
      name: v.string(),
      redirectUri: v.string(),
      // Where the person is sent back to, and the app KRNL OS knows that address as (null: it does not).
      host: v.string(),
      verifiedAs: v.union(v.null(), v.string()),
      resource: v.string(),
      canWrite: v.boolean(),
    }),
  ),
  handler: async (ctx, args) => {
    await requireUser(ctx);
    const client = await clientFor(ctx, args.clientId);
    if (!client || !requestValid(args, client.redirectUris) || !(await stillOpen(ctx, client))) return null;
    return {
      name: client.name,
      redirectUri: args.redirectUri,
      host: new URL(args.redirectUri).hostname,
      verifiedAs: verifiedApp(args.redirectUri),
      resource: mcpResource(),
      canWrite: requestedScopes(args.requestedScope)!.has('write'),
    };
  },
});

/** Removes a registration nobody approved within a day. One that has a grant stays. */
export const expireClient = internalMutation({
  args: { clientId: v.string() },
  returns: v.null(),
  handler: async (ctx, { clientId }) => {
    const client = await clientFor(ctx, clientId);
    if (client && !(await hasGrant(ctx, clientId))) await ctx.db.delete('mcpClients', client._id);
    return null;
  },
});

/** The access the agent called `name` already has here, for the connect screen to start from: an owner or
 *  admin connecting the same name again is reconnecting that agent, not making a new one. */
export const existingAgent = query({
  args: { workspaceId: v.id('workspaces'), name: v.string() },
  returns: v.union(v.null(), v.object({ perms: permsV })),
  handler: async (ctx, args) => {
    const me = await requireMember(ctx, args.workspaceId);
    if (!isAdmin(me)) return null;
    const member = await ctx.db
      .query('members')
      .withIndex('by_workspaceId_and_name', (q) =>
        q.eq('workspaceId', args.workspaceId).eq('name', args.name.trim().slice(0, 60)),
      )
      .first();
    const key = member?.agent?.keyId ? await ctx.db.get('apiKeys', member.agent.keyId) : null;
    return member && !member.removed && key?.invited && !key.revoked ? { perms: key.perms } : null;
  },
});

/** The agent's workspace-wide grant is the one its connection manages: approving the agent again sets it to
 *  the access chosen this time. Project grants (separately configured overrides) are left alone. */
async function setConnectionGrant(ctx: MutationCtx, member: Doc<'members'>, perms: Doc<'apiKeys'>['perms']) {
  const row = await ctx.db
    .query('grants')
    .withIndex('by_memberId_and_projectId', (q) => q.eq('memberId', member._id).eq('projectId', undefined))
    .first();
  if (row) await ctx.db.patch('grants', row._id, { perms });
  else await ctx.db.insert('grants', { workspaceId: member.workspaceId, memberId: member._id, perms });
}

/** The invited key a connection approved as an agent speaks with. Approving the same name again (a
 *  reconnect) keeps the same agent and its history. Its access changes only to what the person chose this
 *  time: with nothing chosen, the key keeps what it had (a replacement for a revoked key too), and an agent
 *  with no past starts with edit access. */
async function agentKeyFor(ctx: MutationCtx, me: Doc<'members'>, raw: string, chosen?: Doc<'apiKeys'>['perms']) {
  const name = raw.trim().slice(0, 60);
  if (!name || /[<>\n]/.test(name)) fail('bad_request', 'Name the agent');
  const existing = await ctx.db
    .query('members')
    .withIndex('by_workspaceId_and_name', (q) => q.eq('workspaceId', me.workspaceId).eq('name', name))
    .first();
  if (existing?.kind === 'human') fail('conflict', `"${name}" is a person here; pick another name`);
  if (existing?.removed) fail('forbidden', `${name} was removed from this workspace; pick another name`);
  let before: Doc<'apiKeys'>['perms'] | undefined;
  if (existing) {
    const key = existing.agent?.keyId ? await ctx.db.get('apiKeys', existing.agent.keyId) : null;
    if (!key?.invited) fail('conflict', `${name} is an agent on one of your devices; pick another name`);
    if (!key.revoked) {
      if (chosen) {
        await ctx.db.patch('apiKeys', key._id, { perms: chosen });
        await setConnectionGrant(ctx, existing, chosen);
      }
      return { keyId: key._id, name };
    }
    before = key.perms;
  }
  const perms = chosen ?? before ?? ALL_EDIT;
  // The key's secret is never shown or kept: only this connection's tokens reach it.
  const secret = newSecret('atlas_');
  const keyId = await ctx.db.insert('apiKeys', {
    workspaceId: me.workspaceId,
    label: name,
    tokenHash: await sha256(secret),
    hint: secret.slice(-4),
    perms,
    createdBy: me._id,
    revoked: false,
    invited: true,
  });
  if (existing) {
    await ctx.db.patch('members', existing._id, { agent: { ...existing.agent!, keyId } });
    await setConnectionGrant(ctx, existing, perms);
  }
  return { keyId, name };
}

export const consent = mutation({
  args: {
    ...requestArgs,
    workspaceId: v.id('workspaces'),
    scope: scopeV,
    // 'agent': the client joins as its own agent member (check in, chat, issues), not as the person.
    as: v.optional(v.union(v.literal('me'), v.literal('agent'))),
    agentName: v.optional(v.string()),
    agentPerms: v.optional(permsV),
  },
  returns: v.object({ code: v.string(), redirectUri: v.string() }),
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    const member = await requireMember(ctx, args.workspaceId);
    if (member.kind !== 'human' || member.userId !== user._id || !(await ctx.db.get('workspaces', args.workspaceId)))
      fail('forbidden', 'A current human membership is required');
    const client = await clientFor(ctx, args.clientId);
    if (
      !client ||
      !requestValid(args, client.redirectUris) ||
      !(await stillOpen(ctx, client)) ||
      (args.scope === 'write' && !requestedScopes(args.requestedScope)!.has('write'))
    )
      fail('bad_request', 'Invalid OAuth request');
    let agent: { keyId: Id<'apiKeys'>; name: string } | null = null;
    if (args.as === 'agent') {
      if (!isAdmin(member)) fail('forbidden', 'Only an owner or admin can connect an agent');
      if (args.scope !== 'write') fail('bad_request', 'An agent connection needs edit access');
      agent = await agentKeyFor(ctx, member, args.agentName ?? client.name, args.agentPerms);
    }
    const resource = mcpResource();
    const grantId = await ctx.db.insert('mcpGrants', {
      clientId: client.clientId,
      userId: user._id,
      memberId: member._id,
      workspaceId: args.workspaceId,
      scope: args.scope,
      resource,
      createdAt: Date.now(),
      ...(agent ? { agentKeyId: agent.keyId, agentName: agent.name } : {}),
    });
    const code = newSecret('atlas_code_');
    await ctx.db.insert('mcpCodes', {
      codeHash: await sha256(code),
      grantId,
      clientId: client.clientId,
      redirectUri: args.redirectUri,
      resource,
      challenge: args.challenge,
      expiresAt: Date.now() + 2 * MINUTE,
    });
    return { code, redirectUri: args.redirectUri };
  },
});

async function liveGrant(ctx: QueryCtx | MutationCtx, tokenHash: string) {
  const token = await ctx.db
    .query('mcpTokens')
    .withIndex('by_tokenHash', (q) => q.eq('tokenHash', tokenHash))
    .unique();
  if (!token || token.kind !== 'access' || token.revokedAt !== undefined || token.expiresAt <= Date.now()) return null;
  const grant = await ctx.db.get('mcpGrants', token.grantId);
  if (!grant || grant.revokedAt !== undefined || grant.resource !== mcpResource()) return null;
  // The consenting person stays a member, or the connection (theirs or their agent's) ends.
  const member = await currentGrantMember(ctx, grant);
  return member ? { grant, member } : null;
}

/** Checked in each read and final write transaction. This is always the consenting human; a
 *  connection approved as an agent never acts as them. */
export async function principalFor(ctx: QueryCtx | MutationCtx, tokenHash: string) {
  const live = await liveGrant(ctx, tokenHash);
  if (!live || live.grant.agentKeyId) return null;
  const { grant, member } = live;
  return {
    grantId: grant._id,
    scope: grant.scope,
    workspaceId: grant.workspaceId,
    memberId: member._id,
    member,
    resource: grant.resource,
  };
}

/** Whether the OAuth connection behind an agent's credential is still live: its grant is unrevoked, its
 *  consenting person still stands, and the key it speaks with is the one it was approved with. An agent
 *  credential that came from such a connection is checked here as well as at each dispatch, so a revoke
 *  stops file links and document writes already on their way. */
export async function agentGrantLive(ctx: QueryCtx | MutationCtx, grantTokenHash: string, keyTokenHash: string) {
  const live = await liveGrant(ctx, grantTokenHash);
  if (!live?.grant.agentKeyId) return false;
  const key = await ctx.db.get('apiKeys', live.grant.agentKeyId);
  return !!key && !key.revoked && key.tokenHash === keyTokenHash && key.workspaceId === live.grant.workspaceId;
}

export const agentGrant = internalQuery({
  args: { grantTokenHash: v.string(), keyTokenHash: v.string() },
  returns: v.boolean(),
  handler: (ctx, a) => agentGrantLive(ctx, a.grantTokenHash, a.keyTokenHash),
});

async function currentGrantMember(
  ctx: QueryCtx | MutationCtx,
  grant: { memberId: Id<'members'>; workspaceId: Id<'workspaces'>; userId: Id<'users'> },
) {
  const member = await ctx.db.get('members', grant.memberId);
  if (
    !member ||
    member.removed ||
    member.kind !== 'human' ||
    member.userId !== grant.userId ||
    member.workspaceId !== grant.workspaceId ||
    // An account waiting to be deleted connects nothing (KOB-17).
    !(await ctx.db.get('users', grant.userId).then((u) => u && !u.deletion)) ||
    !(await ctx.db.get('workspaces', grant.workspaceId)) ||
    // Connections stop the moment the workspace's deletion is asked for (KOB-17).
    (await closingAt(ctx, grant.workspaceId))
  )
    return null;
  return member;
}

export const authenticate = internalQuery({
  args: { tokenHash: v.string(), resource: v.string() },
  returns: v.union(
    v.null(),
    v.object({
      grantId: v.id('mcpGrants'),
      scope: scopeV,
      workspaceId: v.id('workspaces'),
      memberId: v.id('members'),
      tokenHash: v.string(),
      // Approved as an agent: speak as it, by its key's hash.
      agent: v.optional(v.object({ name: v.string(), tokenHash: v.string() })),
    }),
  ),
  handler: async (ctx, args) => {
    if (args.resource !== mcpResource()) return null;
    const live = await liveGrant(ctx, args.tokenHash);
    if (live?.grant.agentKeyId) {
      const key = await ctx.db.get('apiKeys', live.grant.agentKeyId);
      if (!key || key.revoked || key.workspaceId !== live.grant.workspaceId) return null;
      return {
        grantId: live.grant._id,
        scope: live.grant.scope,
        workspaceId: live.grant.workspaceId,
        memberId: live.member._id,
        tokenHash: args.tokenHash,
        agent: { name: live.grant.agentName ?? key.label, tokenHash: key.tokenHash },
      };
    }
    const principal = await principalFor(ctx, args.tokenHash);
    return principal
      ? {
          grantId: principal.grantId,
          scope: principal.scope,
          workspaceId: principal.workspaceId,
          memberId: principal.memberId,
          tokenHash: args.tokenHash,
        }
      : null;
  },
});

export const register = internalMutation({
  args: { args: v.any() },
  returns: v.any(),
  handler: async (ctx, { args }) => {
    const key = await callerKey(ctx);
    if (!(await limiter.limit(ctx, 'mcpRegister', { key })).ok || !(await limiter.limit(ctx, 'mcpRegisterAll')).ok)
      return { error: 'temporarily_unavailable' };
    if (!object(args)) return { error: 'invalid_client_metadata' };
    const redirects = args.redirect_uris;
    const grants = args.grant_types;
    const responses = args.response_types;
    if (
      !Array.isArray(redirects) ||
      redirects.length < 1 ||
      redirects.length > 10 ||
      !redirects.every(validRedirect) ||
      new Set(redirects).size !== redirects.length ||
      // Every client is public with PKCE. A requested secret-based method is answered with
      // "none" (RFC 7591 lets the server choose), which clients then use.
      (args.token_endpoint_auth_method !== undefined && typeof args.token_endpoint_auth_method !== 'string') ||
      (grants !== undefined && (!Array.isArray(grants) || !grants.includes('authorization_code'))) ||
      (responses !== undefined && (!Array.isArray(responses) || !responses.includes('code')))
    )
      return { error: 'invalid_client_metadata' };
    // Display only the client's name and exact callback host; no arbitrary logos/URLs are fetched.
    const rawName = text(args, 'client_name').trim();
    // eslint-disable-next-line no-control-regex -- control characters are exactly what a client name must not hold
    if (rawName.length > 200 || /[\u0000-\u001f\u007f]/.test(rawName)) return { error: 'invalid_client_metadata' };
    const clientId = newSecret('atlas_client_');
    const name = rawName.slice(0, 120) || 'MCP client';
    await ctx.db.insert('mcpClients', { clientId, name, redirectUris: redirects, createdAt: Date.now() });
    await ctx.scheduler.runAfter(CLIENT_TTL, internal.mcpOAuth.expireClient, { clientId });
    return {
      client_id: clientId,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: name,
      redirect_uris: redirects,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    };
  },
});

export const exchange = internalMutation({
  args: { args: v.any() },
  returns: v.any(),
  handler: async (ctx, { args }) => {
    const key = await callerKey(ctx);
    if (!(await limiter.limit(ctx, 'mcpExchange', { key })).ok || !(await limiter.limit(ctx, 'mcpExchangeAll')).ok)
      return { error: 'temporarily_unavailable' };
    if (!object(args)) return { error: 'invalid_request' };
    const clientId = text(args, 'client_id');
    if (!clientId || !(await clientFor(ctx, clientId)) || !sameResource(text(args, 'resource'), mcpResource()))
      return { error: 'invalid_grant' };
    const resource = mcpResource();
    let grantId: Id<'mcpGrants'>;
    let family = newSecret('family_');
    if (args.grant_type === 'authorization_code') {
      const verifier = text(args, 'code_verifier');
      const code = text(args, 'code');
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || !/^atlas_code_[A-Za-z0-9_-]{43}$/.test(code))
        return { error: 'invalid_grant' };
      const hash = await sha256(code);
      const authorization = await ctx.db
        .query('mcpCodes')
        .withIndex('by_codeHash', (q) => q.eq('codeHash', hash))
        .unique();
      const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
      const challenge = btoa(String.fromCharCode(...bytes))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
      if (
        !authorization ||
        authorization.expiresAt <= Date.now() ||
        authorization.clientId !== clientId ||
        authorization.redirectUri !== args.redirect_uri ||
        authorization.resource !== resource ||
        authorization.challenge !== challenge
      )
        return { error: 'invalid_grant' };
      const grant = await ctx.db.get('mcpGrants', authorization.grantId);
      if (!grant || grant.revokedAt !== undefined || !(await currentGrantMember(ctx, grant)))
        return { error: 'invalid_grant' };
      if (authorization.usedAt !== undefined) {
        await ctx.db.patch('mcpGrants', authorization.grantId, { revokedAt: Date.now() });
        return { error: 'invalid_grant' };
      }
      if (!sameScope(args, grant.scope)) return { error: 'invalid_scope' };
      // Checked before the code is spent, so a rate-limited exchange can be retried with the same code.
      if (!(await limiter.limit(ctx, 'mcpGrantExchange', { key: grant._id })).ok) return { error: 'temporarily_unavailable' };
      await ctx.db.patch('mcpCodes', authorization._id, { usedAt: Date.now() });
      grantId = authorization.grantId;
    } else if (args.grant_type === 'refresh_token') {
      const refresh = text(args, 'refresh_token');
      if (!/^atlas_refresh_[A-Za-z0-9_-]{43}$/.test(refresh)) return { error: 'invalid_grant' };
      const hash = await sha256(refresh);
      const token = await ctx.db
        .query('mcpTokens')
        .withIndex('by_tokenHash', (q) => q.eq('tokenHash', hash))
        .unique();
      if (!token || token.kind !== 'refresh' || token.expiresAt <= Date.now() || token.revokedAt !== undefined)
        return { error: 'invalid_grant' };
      const grant = await ctx.db.get('mcpGrants', token.grantId);
      if (!grant || grant.clientId !== clientId || grant.resource !== resource || grant.revokedAt !== undefined)
        return { error: 'invalid_grant' };
      // A replay invalidates the whole authorization, including its newer access/refresh tokens.
      if (token.usedAt !== undefined) {
        await ctx.db.patch('mcpGrants', grant._id, { revokedAt: Date.now() });
        return { error: 'invalid_grant' };
      }
      if (!sameScope(args, grant.scope)) return { error: 'invalid_scope' };
      if (!(await limiter.limit(ctx, 'mcpGrantExchange', { key: grant._id })).ok) return { error: 'temporarily_unavailable' };
      await ctx.db.patch('mcpTokens', token._id, { usedAt: Date.now() });
      grantId = token.grantId;
      family = token.family;
    } else return { error: 'unsupported_grant_type' };
    const grant = await ctx.db.get('mcpGrants', grantId);
    if (
      !grant ||
      grant.revokedAt !== undefined ||
      grant.clientId !== clientId ||
      grant.resource !== resource ||
      !(await currentGrantMember(ctx, grant))
    )
      return { error: 'invalid_grant' };
    const access = newSecret('atlas_mcp_');
    const refresh = newSecret('atlas_refresh_');
    await ctx.db.insert('mcpTokens', {
      tokenHash: await sha256(access),
      grantId,
      kind: 'access',
      expiresAt: Date.now() + 15 * MINUTE,
      family,
    });
    await ctx.db.insert('mcpTokens', {
      tokenHash: await sha256(refresh),
      grantId,
      kind: 'refresh',
      expiresAt: Date.now() + 30 * 86400_000,
      family,
    });
    return {
      access_token: access,
      token_type: 'Bearer',
      expires_in: 15 * 60,
      refresh_token: refresh,
      scope: grant.scope,
    };
  },
});

export const list = query({
  args: {
    paginationOpts: v.object({
      numItems: v.number(),
      cursor: v.union(v.string(), v.null()),
      endCursor: v.optional(v.string()),
    }),
  },
  returns: v.object({
    page: v.array(
      v.object({
        id: v.id('mcpGrants'),
        name: v.string(),
        workspaceId: v.id('workspaces'),
        workspaceName: v.string(),
        scope: scopeV,
        agent: v.optional(v.string()),
        revoked: v.boolean(),
        createdAt: v.number(),
      }),
    ),
    isDone: v.boolean(),
    continueCursor: v.string(),
  }),
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    const opts = args.paginationOpts;
    if (!Number.isInteger(opts.numItems) || opts.numItems < 1 || opts.numItems > 50)
      fail('bad_request', 'Invalid connection page size');
    const result = await ctx.db
      .query('mcpGrants')
      .withIndex('by_userId', (q) => q.eq('userId', user._id))
      .order('desc')
      .paginate(opts);
    return {
      isDone: result.isDone,
      continueCursor: result.continueCursor,
      page: await Promise.all(
        result.page.map(async (grant) => ({
          id: grant._id,
          name: (await clientFor(ctx, grant.clientId))?.name ?? 'MCP client',
          workspaceId: grant.workspaceId,
          workspaceName: (await ctx.db.get('workspaces', grant.workspaceId))?.name ?? 'Removed workspace',
          scope: grant.scope,
          ...(grant.agentName ? { agent: grant.agentName } : {}),
          revoked: grant.revokedAt !== undefined,
          createdAt: grant.createdAt,
        })),
      ),
    };
  },
});

/** Disconnect several of your own MCP clients at once (KOB-147). Anyone else's is gone, as far as you can tell. */
export const revokeMany = mutation({
  args: { grantIds: v.array(v.id('mcpGrants')) },
  returns: manyV,
  handler: async (ctx, { grantIds }) => {
    const user = await requireUser(ctx);
    return await eachOnce(grantIds, 'connections', async (id) => {
      const grant = await ctx.db.get('mcpGrants', id);
      if (!grant || grant.userId !== user._id) return 'gone';
      if (grant.revokedAt !== undefined) return 'already revoked';
      await ctx.db.patch('mcpGrants', grant._id, { revokedAt: Date.now() });
    });
  },
});

export const revoke = mutation({
  args: { grantId: v.id('mcpGrants') },
  returns: v.null(),
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    const grant = await ctx.db.get('mcpGrants', args.grantId);
    if (!grant || grant.userId !== user._id) fail('forbidden', 'Not your connection');
    if (grant.revokedAt === undefined) await ctx.db.patch('mcpGrants', grant._id, { revokedAt: Date.now() });
    return null;
  },
});
