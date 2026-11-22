import { AsyncLocalStorage } from 'node:async_hooks';
import { aroundEach } from 'vitest';
import { pgTest, type Harness } from '../server/testing';

type FixtureScope = { fixtures: Harness[] | null };
const fixtureScope = new AsyncLocalStorage<FixtureScope>();
aroundEach(async (runTest) => {
  const fixtures: Harness[] = [];
  const scope: FixtureScope = { fixtures };
  try {
    await fixtureScope.run(scope, runTest);
  } finally {
    // Close registration before awaiting teardown, including for async work left by the test.
    scope.fixtures = null;
    const results = await Promise.allSettled(fixtures.map((fixture) => fixture.dispose()));
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  }
});

/** A fresh Atlas on the real engine and a real Postgres (see server/testing.ts). */
export function setup(options?: Parameters<typeof pgTest>[0]) {
  const fixtures = fixtureScope.getStore()?.fixtures;
  if (!fixtures) throw new Error('setup() must run inside an active test');
  const fixture = pgTest(options);
  fixtures.push(fixture);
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
