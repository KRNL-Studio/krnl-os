/// <reference types="vite/client" />
import { convexTest } from 'convex-test';
import rateLimiter from '@convex-dev/rate-limiter/test';
import presence from '@convex-dev/presence/test';
import schema from '../convex/schema';

export const modules = import.meta.glob('../convex/**/*.ts');

export function setup() {
  const t = convexTest(schema, modules);
  rateLimiter.register(t);
  presence.register(t);
  return t;
}

/** A signed-in user: a row as Convex Auth makes at sign-up, and a session token
 *  whose subject is "<userId>|<sessionId>". */
export async function signIn(t: ReturnType<typeof setup>, name: string) {
  const userId = await t.run((ctx) => ctx.db.insert('users', { name, email: `${name.toLowerCase()}@example.com` }));
  return t.withIdentity({ name, subject: `${userId}|session-${name}` });
}
