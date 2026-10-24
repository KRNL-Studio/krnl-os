/* One call to a verify instance's API as someone other than Verify Owner, for journeys that need a second
   person: a co-owner, a member to remove. The browser stays signed in as Verify Owner. This runs the app's
   own handler in this process, on the instance's schema, signed in as `test|<name>` through the same
   stand-in the server uses (ATLAS_DEV_AS). Loopback databases only, like the rest of the skill.

     node --import tsx .claude/skills/verify/as-person.mts <schema> <name> <kind> <function> '<json args>'

   Prints the call's value as JSON on its last line. The person is created on their first call. */
const [schema, name, kind, fn, json = '{}'] = process.argv.slice(2);
const database = process.env.ATLAS_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres';
if (!/^atlas_verify_[a-z0-9]+$/.test(schema ?? '') || !name || !['query', 'mutation', 'action'].includes(kind ?? '') || !fn)
  throw new Error("usage: as-person.mts <atlas_verify_*> <name> <query|mutation|action> <module:function> '<json args>'");
if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(database).hostname)) throw new Error('verification requires a loopback database');

Object.assign(process.env, {
  ATLAS_DATABASE_URL: database,
  ATLAS_SCHEMA: schema,
  ATLAS_REALTIME: 'off',
  ATLAS_TOPIC_SECRET: 'verify-as-person',
  ATLAS_DEV_AS: `test|${name.replace(/\W+/g, '-')}`,
  ATLAS_PUBLIC_URL: 'http://127.0.0.1',
});
delete process.env.VERCEL;
const { handle } = await import('../../../hub/server/handler.ts');

async function call(k: string, f: string, args: unknown) {
  const res = await handle(
    new Request('http://127.0.0.1/api/rpc', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer dev' },
      body: JSON.stringify({ calls: [{ kind: k, path: f, args }] }),
    }),
  );
  if (!res.ok) throw new Error(`${f}: HTTP ${res.status}`);
  const [r] = (await res.json()).results;
  if (r.status !== 'success') throw new Error(`${f}: ${r.errorMessage}`);
  return r.value;
}

await call('mutation', 'users:ensure', { name });
console.log(JSON.stringify(await call(kind!, fn, JSON.parse(json)) ?? null));
process.exit(0);
