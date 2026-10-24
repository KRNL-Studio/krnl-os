/**
 * A pass is accepted once. KRNL OS gives every pass its own random id (`jti`), and the handler refuses an id
 * it has already seen until that pass expires, which is at most MAX_PASS_SECONDS (300 s) after it was signed.
 * A pass copied from a log, a proxy or a screenshot is then worth nothing once the real one has been used.
 */
export interface ReplayStore {
  /**
   * Remember `jti` until `expiresAt`, and say whether it was already remembered: true means a replay, and the
   * pass is refused. The check and the write must be one atomic step, or two requests with the same pass can
   * both get in (Redis `SET key 1 NX EXAT …`, or an INSERT that fails on a duplicate).
   */
  seen(jti: string, expiresAt: Date): Promise<boolean>;
}

/** How many passes the default store holds at once. A pass is one call, and a member can ask for 30 a minute. */
export const MEMORY_REPLAY_LIMIT = 10_000;

/**
 * The default store: this server's memory, which is enough when one process answers every request. It holds at
 * most `max` passes that are still good (10 000 unless told otherwise), and drops each when it expires. When it is
 * full of passes that are all still good it refuses the next one rather than forget one, so a flood can lock dev
 * mode for a few minutes but cannot open a replay.
 *
 * Several servers, or serverless functions that do not share memory, each get their own store and cannot see each
 * other's passes: give them a shared one with `replay` on `createDevmodeHandler`.
 */
export function memoryReplayStore(options: { max?: number; now?: () => number } = {}): ReplayStore {
  const max = options.max ?? MEMORY_REPLAY_LIMIT;
  const now = options.now ?? Date.now;
  const held = new Map<string, number>();
  let nextSweep = 0;
  const sweep = (t: number) => {
    for (const [id, until] of held) if (until <= t) held.delete(id);
    nextSweep = t + 30_000;
  };
  return {
    async seen(jti, expiresAt) {
      const t = now();
      if (t >= nextSweep || held.size >= max) sweep(t);
      if ((held.get(jti) ?? 0) > t) return true;
      if (held.size >= max) return true;
      held.set(jti, expiresAt.getTime());
      return false;
    },
  };
}
