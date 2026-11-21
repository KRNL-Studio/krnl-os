import { afterEach } from 'vitest';
import { pgTest, type Harness } from '../server/testing';

const fixtures = new Set<Harness>();
afterEach(async () => {
  for (const fixture of fixtures) await fixture.dispose();
  fixtures.clear();
});

/** A fresh Atlas on the real engine and a real Postgres (see server/testing.ts). */
export function setup(options?: Parameters<typeof pgTest>[0]) {
  const fixture = pgTest(options);
  fixtures.add(fixture);
  return fixture;
}

/** A signed-in user with a provisioned row. */
export async function signIn(t: ReturnType<typeof setup>, name: string) {
  const as = t.withIdentity({
    name,
    email: `${name.toLowerCase()}@example.com`,
    tokenIdentifier: `test|${name}`,
    subject: name,
  });
  const { api } = await import('../convex/_generated/api');
  await as.mutation(api.users.ensure, {});
  return as;
}
