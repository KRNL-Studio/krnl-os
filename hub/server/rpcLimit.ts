// A per-caller limit on /api/rpc: calls per minute, counted in Postgres so every instance shares
// one count. A signed-in caller is counted by their account, anyone else by network address.
import { createHash } from 'node:crypto';
import type { Sql } from 'postgres';

const WINDOW_MS = 60_000;
/** Calls (not requests: a batch counts each call) per caller per minute. ATLAS_RPC_LIMIT overrides it. */
export const RPC_CALLS_PER_MINUTE = 1200;

const hash = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 32);

export function rpcCaller(identity: { tokenIdentifier: string } | null, ip: string | null): string {
  return identity ? `u:${hash(identity.tokenIdentifier)}` : `ip:${ip ? hash(ip) : 'unknown'}`;
}

/** Count `calls` against the caller's window. Fails open: a counting error never blocks the app. */
export async function takeRpcCalls(
  sql: Sql<any>,
  schema: string,
  caller: string,
  calls: number,
  now = Date.now(),
  /** Another endpoint's own ceiling, counted under its own caller key. */
  limit = Number(process.env.ATLAS_RPC_LIMIT) || RPC_CALLS_PER_MINUTE,
): Promise<{ ok: true } | { ok: false; retryAfter: number }> {
  const window = Math.floor(now / WINDOW_MS) * WINDOW_MS;
  try {
    const [row] = (await sql.begin('read write', (tx) => tx.unsafe(
      `insert into ${schema}.rpc_calls as r (caller, window_start, calls) values ($1, $2, $3)
         on conflict (caller) do update set calls = case when r.window_start = excluded.window_start then r.calls + excluded.calls else excluded.calls end, window_start = excluded.window_start
         returning calls`,
      [caller, window, calls],
    ))) as unknown as { calls: number }[];
    if (row.calls <= limit) return { ok: true };
    return { ok: false, retryAfter: Math.max(1, Math.ceil((window + WINDOW_MS - now) / 1000)) };
  } catch (err) {
    console.error('[rpc] rate limit unavailable', err);
    return { ok: true };
  }
}

/** Forget callers not seen for an hour (run by the jobs sweep). */
export async function purgeRpcCalls(sql: Sql<any>, schema: string, now = Date.now()) {
  await sql.begin('read write', (tx) => tx.unsafe(`delete from ${schema}.rpc_calls where window_start < $1`, [now - 60 * WINDOW_MS]));
}
