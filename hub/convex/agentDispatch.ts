import { v, ConvexError } from 'convex/values';
import { internalAction } from './_generated/server';
import { internal } from './_generated/api';
import { READ_ACTIONS, readThatWrites } from './agentApi';
import { limiter } from './agentLimits';
import { REVOKED_CONNECTION } from './lib/access';
import { SESSION, validSessionId } from './lib/sessionRoute';
import { isDocsTool } from './lib/whatsTrue';
import { createTools, unknownApiArguments } from '../public/agent/atlas-tools.mjs';
import { coreOnlyToolError, legacyArgumentsError, legacyTools } from '../shared/coreOnlyTools';

export const AGENT_STATUS: Record<string, number> = {
  bad_request: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  rate_limited: 429,
  timeout: 504,
};

/** The tool behind each action, so a call over HTTP is held to the arguments its tool takes, as one over MCP is.
 *  Only what this backend does: never a tool or argument that only the Rust core has (shared/coreOnlyTools.ts). */
const TOOL_OF = new Map(legacyTools(createTools()).map((t) => [t.action, t]));

// The GitHub tools that ask GitHub itself, so they run as an action (github.ts, KOB-140).
const GITHUB = ['github_repos', 'github_link', 'github_import_issues'];
// The Releases tools that ask what changed?, as an action too (whatChanged.ts, KOB-142).
const RELEASES = ['release_products', 'release_enable', 'release_unlink', 'release_drafts', 'release_capture'];
const RICH = ['doc_read', 'doc_write', 'doc_restore', 'knowledge_import', 'knowledge_export', 'knowledge_restore'];

/** What a read-only workspace API key may call (KOB-144): reads, on every route, and checking in. */
const readOnlyMay = (action: string, args: unknown) =>
  action === 'checkin' || ((READ_ACTIONS.has(action) || !!TOOL_OF.get(action)?.readOnly) && !readThatWrites(action, args));

type Reply =
  | { result: unknown }
  | { error: { code: string; message: string }; status: number; retryAfter?: number };

const limited = (retryAfter: number | undefined, reads: boolean): Reply => {
  const seconds = Math.max(1, Math.ceil((retryAfter ?? 1000) / 1000));
  const message = `Too many ${reads ? 'reads' : 'calls'}; try again in ${seconds}s${reads ? '. Use the live feed instead of polling.' : ''}`;
  return { error: { code: 'rate_limited', message }, status: 429, retryAfter: seconds };
};

/**
 * One agent call, by the hash of its credential (a device or invited key, a run's token, or the
 * key behind a cloud agent's OAuth grant). POST /api/agent and the remote MCP endpoint both come
 * through here, so every agent gets the same rules and the same per-key limits.
 */
export const dispatch = internalAction({
  args: {
    tokenHash: v.string(),
    agent: v.string(),
    action: v.string(),
    args: v.any(),
    grantTokenHash: v.optional(v.string()),
    // The Claude Code or Codex session calling, sent by the MCP server on a device (liveSessions.ts).
    session: v.optional(SESSION),
  },
  returns: v.any(),
  handler: async (ctx, { tokenHash, agent, action, args, grantTokenHash, session }): Promise<Reply> => {
    try {
      // An agent acting through an OAuth connection: the connection must still be live for every call.
      if (grantTokenHash !== undefined && !(await ctx.runQuery(internal.mcpOAuth.agentGrant, { grantTokenHash, keyTokenHash: tokenHash }))) {
        return { error: { code: 'forbidden', message: REVOKED_CONNECTION }, status: 403 };
      }
      // A tool only the Rust core has is refused by name, not as an unknown action.
      const coreOnly = coreOnlyToolError(action);
      if (coreOnly) return { error: { code: 'bad_request', message: coreOnly }, status: 400 };
      // A misspelt field is refused before anything is done, never ignored (KOB-69): `archive: true` used to rename
      // a board and leave it unarchived.
      const tool = TOOL_OF.get(action);
      const unknown = tool && args && typeof args === 'object' && !Array.isArray(args) ? unknownApiArguments(tool, args) : [];
      if (tool && unknown.length) return { error: { code: 'bad_request', message: legacyArgumentsError(tool, unknown) }, status: 400 };
      if (session && !validSessionId(session.id)) return { error: { code: 'bad_request', message: 'session.id must be the CLI’s own session id' }, status: 400 };
      // Asked only once the call is within its limits, so a limited call runs nothing at all.
      const readOnlyRefusal = async (): Promise<Reply | null> =>
        !readOnlyMay(action, args) && (await ctx.runQuery(internal.keys.readOnly, { tokenHash }))
          ? { error: { code: 'forbidden', message: `level: this workspace API key is read-only, so it cannot use ${action}` }, status: 403 }
          : null;
      const answer = async (result: unknown): Promise<Reply> => {
        // While the legacy app is frozen for the move (server/freeze.ts) the session is not marked seen, and the
        // answer still goes out.
        if (session)
          await ctx.runMutation(internal.liveSessions.seen, { tokenHash, agent, session }).catch((error: unknown) => {
            if ((error as { data?: { code?: unknown } } | null)?.data?.code !== 'frozen') throw error;
          });
        return { result };
      };
      if (action === 'db_import_sheet') {
        const { ok, retryAfter } = await limiter.limit(ctx, 'agentWrite', { key: tokenHash });
        if (!ok) return limited(retryAfter, false);
        const refused = await readOnlyRefusal();
        if (refused) return refused;
        return await answer(await ctx.runAction(internal.databaseSheets.call, { tokenHash, agent, args: args ?? {}, ...(grantTokenHash !== undefined ? { grantTokenHash } : {}) }));
      }
      if (isDocsTool(action)) {
        // what's true?'s docs tools: reads with the project's token, through the one list it may send (whatsTrue.ts).
        const { ok, retryAfter } = await limiter.limit(ctx, 'agentRead', { key: tokenHash });
        if (!ok) return limited(retryAfter, true);
        return await answer(await ctx.runAction(internal.whatsTrue.agentCall, { tokenHash, agent, action, args: args ?? {}, ...(grantTokenHash !== undefined ? { grantTokenHash } : {}) }));
      }
      if (GITHUB.includes(action)) {
        const { ok, retryAfter } = await limiter.limit(ctx, action === 'github_repos' ? 'agentRead' : 'agentWrite', { key: tokenHash });
        if (!ok) return limited(retryAfter, action === 'github_repos');
        const refused = await readOnlyRefusal();
        if (refused) return refused;
        return await answer(await ctx.runAction(internal.github.agentCall, { tokenHash, agent, action, args: args ?? {}, ...(grantTokenHash !== undefined ? { grantTokenHash } : {}) }));
      }
      if (RELEASES.includes(action)) {
        const reads = action === 'release_products' || action === 'release_drafts';
        const { ok, retryAfter } = await limiter.limit(ctx, reads ? 'agentRead' : 'agentWrite', { key: tokenHash });
        if (!ok) return limited(retryAfter, reads);
        const refused = await readOnlyRefusal();
        if (refused) return refused;
        return await answer(await ctx.runAction(internal.whatChanged.agentCall, { tokenHash, agent, action, args: args ?? {}, ...(grantTokenHash !== undefined ? { grantTokenHash } : {}) }));
      }
      if (RICH.includes(action)) {
        const { ok, retryAfter } = await limiter.limit(ctx, ['doc_read', 'knowledge_export'].includes(action) ? 'agentRead' : 'agentWrite', { key: tokenHash });
        if (!ok) return limited(retryAfter, false);
        const refused = await readOnlyRefusal();
        if (refused) return refused;
        return await answer(await ctx.runAction(internal.knowledgeTransport.call, { tokenHash, agent, action, args: args ?? {}, ...(grantTokenHash !== undefined ? { grantTokenHash } : {}) }));
      }
      const call = { tokenHash, agent, action, args: args ?? {} };
      if (READ_ACTIONS.has(action) && !readThatWrites(action, args)) {
        // Reads run as a query (no writes). Throttled per key, so a runaway poll loop cannot eat the plan.
        const { ok, retryAfter } = await limiter.limit(ctx, 'agentRead', { key: tokenHash });
        if (!ok) return limited(retryAfter, true);
        const r = await ctx.runQuery(internal.agentApi.read, call);
        if (!r.needsMember) return await answer(r.result);
      }
      const refused = await readOnlyRefusal();
      if (refused) return refused;
      const result = await ctx.runMutation(internal.agentApi.call, { ...call, ...(session ? { session } : {}) });
      if (action === 'summon' && result && typeof result === 'object' && 'error' in result) {
        const refusal = result as { error: { code: string; message: string } };
        return { error: refusal.error, status: AGENT_STATUS[refusal.error.code] ?? 400 };
      }
      return { result };
    } catch (e) {
      if (e instanceof ConvexError) {
        const d = e.data as { code?: string; message?: string };
        return { error: { code: d.code ?? 'error', message: d.message ?? 'Failed' }, status: AGENT_STATUS[d.code ?? ''] ?? 400 };
      }
      throw e;
    }
  },
});
