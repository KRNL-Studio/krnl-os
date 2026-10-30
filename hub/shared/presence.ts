// Presence passes. Each tab says "here" on its workspace's presence channel, and anyone in the
// workspace may send there, so a bare member id could be anyone's. The server signs each member a
// pass for their own id in that room (convex/presence.ts), and listeners count a "here" only when
// its pass checks out with the room's public key. Nobody but the server can make a pass.

/** The public half of the presence key, as a JWK for WebCrypto. */
export type PresenceKey = { kty: 'EC'; crv: 'P-256'; x: string; y: string };

/** What a pass signs: one member, in one room. */
export const presenceClaim = (topic: string, memberId: string) => `atlas-presence:${topic}:${memberId}`;

/** On a board's room the pass names the member and their name together (convex/presence.ts boardRoom). */
export const boardPresenceId = (memberId: string, name: string) => JSON.stringify([memberId, name]);

const bytes = (b64url: string) => {
  const raw = atob(b64url.replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
};

const keys = new Map<string, ReturnType<typeof crypto.subtle.importKey>>();
function importKey(key: PresenceKey) {
  const id = `${key.x}.${key.y}`;
  if (!keys.has(id)) keys.set(id, crypto.subtle.importKey('jwk', key, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']));
  return keys.get(id)!;
}

/** Whether a message on a presence channel really comes from the member it names. */
export async function verifyPresence(key: PresenceKey, topic: string, payload: { userId?: unknown; pass?: unknown }) {
  if (typeof payload.userId !== 'string' || typeof payload.pass !== 'string') return false;
  try {
    return await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      await importKey(key),
      bytes(payload.pass),
      new TextEncoder().encode(presenceClaim(topic, payload.userId)),
    );
  } catch {
    return false;
  }
}
