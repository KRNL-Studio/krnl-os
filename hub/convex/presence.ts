import { createECDH, createHash, createPrivateKey, sign, type KeyObject } from 'node:crypto';
import { v } from 'convex/values';
import { query } from './_generated/server';
import { access, fail, memberOf } from './lib/access';
import { topicFor } from '../server/engine/runtime';
import { boardPresenceId, presenceClaim, type PresenceKey } from '../shared/presence';

/* Who is online is Realtime presence, kept by the browsers themselves on one
   channel per workspace (src/backend/presence.ts); nothing is written here.
   This hands a member the channel's name and a pass for their own id there. The channel is
   private: Realtime admits only listeners whose pass names the workspace
   (supabase/atlas-provision.sql). Any member may send on it, so a "here" counts only with a pass
   the server signed for that member (shared/presence.ts). */
export const room = query({
  args: { roomId: v.string() },
  returns: v.object({
    topic: v.string(),
    memberId: v.id('members'),
    pass: v.string(),
    key: v.object({ kty: v.literal('EC'), crv: v.literal('P-256'), x: v.string(), y: v.string() }),
  }),
  handler: async (ctx, { roomId }) => {
    const ws = ctx.db.normalizeId('workspaces', roomId);
    if (!ws) fail('bad_request', 'Unknown room');
    const me = await memberOf(ctx, ws);
    if (!me) fail('forbidden', 'You are not in this workspace');
    const topic = topicFor(`presence:${ws}`, `p${ws}`);
    const signer = presenceSigner();
    const pass = sign('sha256', Buffer.from(presenceClaim(topic, me._id)), {
      key: signer.key,
      dsaEncoding: 'ieee-p1363',
    }).toString('base64url');
    return { topic, memberId: me._id, pass, key: signer.publicKey };
  },
});

/* Who is on a board, and where (KOB-109): the same kind of room, one per board, handed only to those who
   can see the board. Its pass names the member and their name together, so the people on a board are
   named by the server, also to a guest who cannot see the workspace's member list. */
export const boardRoom = query({
  args: { boardId: v.id('boards') },
  returns: v.union(
    v.null(),
    v.object({
      topic: v.string(),
      memberId: v.id('members'),
      name: v.string(),
      pass: v.string(),
      key: v.object({ kty: v.literal('EC'), crv: v.literal('P-256'), x: v.string(), y: v.string() }),
    }),
  ),
  handler: async (ctx, { boardId }) => {
    const board = await ctx.db.get('boards', boardId);
    if (!board || board.archived) return null;
    const me = await memberOf(ctx, board.workspaceId);
    if (!me || !(await access(ctx, me).can(board, 'boards', 'view'))) return null;
    const topic = topicFor(`board-presence:${board._id}`, `p${board.workspaceId}`);
    const signer = presenceSigner();
    const pass = sign('sha256', Buffer.from(presenceClaim(topic, boardPresenceId(me._id, me.name))), {
      key: signer.key,
      dsaEncoding: 'ieee-p1363',
    }).toString('base64url');
    return { topic, memberId: me._id, name: me.name, pass, key: signer.publicKey };
  },
});

let signer: { seed: string; key: KeyObject; publicKey: PresenceKey } | null = null;

/** The presence key pair. It is derived from the topic secret, so every server instance signs with
 *  the same key and there is no new secret to keep. The derivation goes through topicFor, whose
 *  scopes here are never a topic anyone listens on. */
function presenceSigner() {
  const seed = createHash('sha256')
    .update(topicFor('presence-signing-key:1', 'g'))
    .update(topicFor('presence-signing-key:2', 'g'))
    .digest();
  if (signer?.seed !== seed.toString('hex')) {
    const ecdh = createECDH('prime256v1');
    ecdh.setPrivateKey(seed);
    const point = ecdh.getPublicKey();
    const publicKey: PresenceKey = {
      kty: 'EC',
      crv: 'P-256',
      x: point.subarray(1, 33).toString('base64url'),
      y: point.subarray(33).toString('base64url'),
    };
    const key = createPrivateKey({ key: { ...publicKey, d: seed.toString('base64url') }, format: 'jwk' });
    signer = { seed: seed.toString('hex'), key, publicKey };
  }
  return signer;
}
