// Passes for Supabase Realtime. Atlas announces changes on private channels, and Realtime lets a
// client listen only when its pass, a short-lived JWT signed with the project's JWT secret,
// names the topic's home (see the atlas_listen policy in supabase/atlas-provision.sql):
// `atlas_user` for `u<id>` topics, `atlas_workspaces` for `w<id>` topics.
//
// The pass carries the `anon` role on purpose. The Supabase project is shared with other apps
// whose tables grant `authenticated` access, and `anon` is what the public key already gives
// anyone, so a pass adds nothing outside Atlas's own channels. It lasts ten minutes; clients
// fetch a new one before then, and someone removed from a workspace gets a pass without it.
import { createHmac } from 'node:crypto';
import type { TopicAccess } from './engine/runtime';

export const PASS_SECONDS = 600;

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

/** A signed pass for this access, or null when Atlas has no Realtime secret (local development). */
export function realtimePass(access: NonNullable<TopicAccess>, secret = process.env.ATLAS_REALTIME_JWT_SECRET, now = Date.now()) {
  if (!secret) return null;
  const iat = Math.floor(now / 1000);
  const exp = iat + PASS_SECONDS;
  const header = b64({ alg: 'HS256', typ: 'JWT' });
  const payload = b64({
    role: 'anon',
    atlas: '1',
    ...(access.userId ? { atlas_user: access.userId } : {}),
    // An object, so the policy can test membership with jsonb's `?`.
    atlas_workspaces: Object.fromEntries([...access.workspaces].map((w) => [w, true])),
    iat,
    exp,
  });
  const signature = createHmac('sha256', secret).update(`${header}.${payload}`).digest('base64url');
  return { token: `${header}.${payload}.${signature}`, expiresAt: exp * 1000 };
}
