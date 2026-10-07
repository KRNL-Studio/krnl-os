import { v } from 'convex/values';
import { RateLimiter, MINUTE } from '@convex-dev/rate-limiter';
import { components } from './_generated/api';
import { mutation, query, internalMutation, internalQuery } from './_generated/server';
import type { QueryCtx, MutationCtx } from './_generated/server';
import type { Id } from './_generated/dataModel';
import { requireMember, requireUser, fail } from './lib/access';
import { newSecret, sha256 } from './keys';
import { mcpResource, validRedirect } from '../server/mcpConfig';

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
  typeof args[key] === 'string' ? (args[key] as string) : '';
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const limiter = new RateLimiter(components.rateLimiter, {
  mcpRegister: { kind: 'token bucket', rate: 30, period: MINUTE, capacity: 30 },
  mcpExchange: { kind: 'token bucket', rate: 120, period: MINUTE, capacity: 120 },
});

type AuthorizationRequest = {
  redirectUri: string;
  resource: string;
  challenge: string;
  responseType: string;
  challengeMethod: string;
  requestedScope?: string;
};
export function requestedScopes(value = 'read'): Set<string> | null {
  if (value.length > 100) return null;
  const scopes = value.trim().split(/ +/);
  return scopes.length && scopes.every((scope) => scope === 'read' || scope === 'write') ? new Set(scopes) : null;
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
function requestValid(args: AuthorizationRequest, redirects: string[]): boolean {
  return (
    args.responseType === 'code' &&
    args.challengeMethod === 'S256' &&
    /^[A-Za-z0-9_-]{43}$/.test(args.challenge) &&
    redirects.includes(args.redirectUri) &&
    validRedirect(args.redirectUri) &&
    args.resource === mcpResource() &&
    requestedScopes(args.requestedScope) !== null
  );
}

/** Validate before presenting consent. No caller-provided origin can change the audience. */
export const inspect = query({
  args: requestArgs,
  returns: v.union(
    v.null(),
    v.object({ name: v.string(), redirectUri: v.string(), resource: v.string(), canWrite: v.boolean() }),
  ),
  handler: async (ctx, args) => {
    await requireUser(ctx);
    const client = await clientFor(ctx, args.clientId);
    if (!client || !requestValid(args, client.redirectUris)) return null;
    return {
      name: client.name,
      redirectUri: args.redirectUri,
      resource: mcpResource(),
      canWrite: requestedScopes(args.requestedScope)!.has('write'),
    };
  },
});

export const consent = mutation({
  args: { ...requestArgs, workspaceId: v.id('workspaces'), scope: scopeV },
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
      (args.scope === 'write' && !requestedScopes(args.requestedScope)!.has('write'))
    )
      fail('bad_request', 'Invalid OAuth request');
    const resource = mcpResource();
    const grantId = await ctx.db.insert('mcpGrants', {
      clientId: client.clientId,
      userId: user._id,
      memberId: member._id,
      workspaceId: args.workspaceId,
      scope: args.scope,
      resource,
      createdAt: Date.now(),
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

/** Checked in each read and final write transaction. This is always the consenting human. */
export async function principalFor(ctx: QueryCtx | MutationCtx, tokenHash: string) {
  const token = await ctx.db
    .query('mcpTokens')
    .withIndex('by_tokenHash', (q) => q.eq('tokenHash', tokenHash))
    .unique();
  if (!token || token.kind !== 'access' || token.revokedAt !== undefined || token.expiresAt <= Date.now()) return null;
  const grant = await ctx.db.get('mcpGrants', token.grantId);
  if (!grant || grant.revokedAt !== undefined || grant.resource !== mcpResource()) return null;
  const member = await currentGrantMember(ctx, grant);
  if (!member) return null;
  return {
    grantId: grant._id,
    scope: grant.scope,
    workspaceId: grant.workspaceId,
    memberId: member._id,
    member,
    resource: grant.resource,
  };
}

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
    !(await ctx.db.get('users', grant.userId)) ||
    !(await ctx.db.get('workspaces', grant.workspaceId))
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
    }),
  ),
  handler: async (ctx, args) => {
    if (args.resource !== mcpResource()) return null;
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
    if (!(await limiter.limit(ctx, 'mcpRegister')).ok) return { error: 'temporarily_unavailable' };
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
      (args.token_endpoint_auth_method !== undefined && args.token_endpoint_auth_method !== 'none') ||
      (grants !== undefined &&
        (!Array.isArray(grants) ||
          !grants.length ||
          !grants.every((g) => g === 'authorization_code' || g === 'refresh_token'))) ||
      (responses !== undefined && (!Array.isArray(responses) || responses.length !== 1 || responses[0] !== 'code'))
    )
      return { error: 'invalid_client_metadata' };
    // Display only the client's name and exact callback host; no arbitrary logos/URLs are fetched.
    const rawName = text(args, 'client_name').trim();
    if (rawName.length > 100 || /[\u0000-\u001f\u007f]/.test(rawName)) return { error: 'invalid_client_metadata' };
    const clientId = newSecret('atlas_client_');
    const name = rawName || 'MCP client';
    await ctx.db.insert('mcpClients', { clientId, name, redirectUris: redirects, createdAt: Date.now() });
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
    if (!(await limiter.limit(ctx, 'mcpExchange')).ok) return { error: 'temporarily_unavailable' };
    if (!object(args)) return { error: 'invalid_request' };
    const clientId = text(args, 'client_id');
    const resource = text(args, 'resource');
    if (!clientId || !(await clientFor(ctx, clientId)) || resource !== mcpResource()) return { error: 'invalid_grant' };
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
          revoked: grant.revokedAt !== undefined,
          createdAt: grant.createdAt,
        })),
      ),
    };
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
