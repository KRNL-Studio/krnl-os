import { pgTest } from '../server/testing';

/** A fresh Atlas on the real engine and a real Postgres (see server/testing.ts). */
export function setup() {
  return pgTest();
}

/** A signed-in user with a provisioned row. */
export async function signIn(t: ReturnType<typeof setup>, name: string) {
  const as = t.withIdentity({ name, email: `${name.toLowerCase()}@example.com`, tokenIdentifier: `test|${name}`, subject: name });
  const { api } = await import('../convex/_generated/api');
  await as.mutation(api.users.ensure, {});
  return as;
}
