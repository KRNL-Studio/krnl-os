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

/** A signed-in user with a provisioned row. */
export async function signIn(t: ReturnType<typeof setup>, name: string) {
  const as = t.withIdentity({ name, email: `${name.toLowerCase()}@example.com`, tokenIdentifier: `test|${name}`, subject: name });
  const { api } = await import('../convex/_generated/api');
  await as.mutation(api.users.ensure, {});
  return as;
}
