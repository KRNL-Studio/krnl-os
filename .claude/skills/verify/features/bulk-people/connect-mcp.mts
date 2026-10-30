/* Connects remote MCP clients for Verify Owner, the way a client does it: it registers, then the owner consents.
   Remote MCP needs an HTTPS origin, which the verify server (plain HTTP) has not got, so this runs the app's own
   handler in this process on the instance's schema, signed in as the instance's user, with a synthetic HTTPS origin
   that is only ever a name: nothing is fetched from it. Loopback databases only, like the rest of the skill.

     node --import tsx connect-mcp.mts <atlas_verify_*> <verify|key user> <workspace id> <client name>...

   Prints the clients' ids as JSON on its last line. */
import { createHash, randomBytes } from 'node:crypto';

const [schema, user, workspaceId, ...names] = process.argv.slice(2);
const database = process.env.ATLAS_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres';
if (!/^atlas_verify_[a-z0-9]+$/.test(schema ?? '') || !/^verify\|[a-z0-9]+$/.test(user ?? '') || !workspaceId || !names.length)
  throw new Error('usage: connect-mcp.mts <atlas_verify_*> <verify|key> <workspace id> <client name>...');
if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(database).hostname)) throw new Error('verification requires a loopback database');

const origin = 'https://127.0.0.1';
Object.assign(process.env, {
  ATLAS_DATABASE_URL: database,
  ATLAS_SCHEMA: schema,
  ATLAS_REALTIME: 'off',
  ATLAS_TOPIC_SECRET: 'verify-connect-mcp',
  ATLAS_DEV_AS: user,
  ATLAS_PUBLIC_URL: origin,
});
delete process.env.VERCEL;
const { handle } = await import('../../../../../hub/server/handler.ts');

async function rpc(kind: string, path: string, args: unknown) {
  const res = await handle(
    new Request(`${origin}/api/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer dev' },
      body: JSON.stringify({ calls: [{ kind, path, args }] }),
    }),
  );
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  const [r] = (await res.json()).results;
  if (r.status !== 'success') throw new Error(`${path}: ${r.errorMessage}`);
  return r.value;
}

const clients: string[] = [];
for (const [i, name] of names.entries()) {
  const redirectUri = `http://127.0.0.1:${40001 + i}/callback`;
  const reg = await handle(
    new Request(`${origin}/api/mcp/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: [redirectUri], client_name: name }),
    }),
  );
  if (reg.status !== 201) throw new Error(`register: ${reg.status} ${await reg.text()}`);
  const { client_id: clientId } = await reg.json();
  const challenge = createHash('sha256').update(randomBytes(32).toString('base64url')).digest('base64url');
  await rpc('mutation', 'mcpOAuth:consent', {
    clientId,
    redirectUri,
    resource: `${origin}/api/mcp`,
    challenge,
    responseType: 'code',
    challengeMethod: 'S256',
    requestedScope: 'read',
    workspaceId,
    scope: 'read',
  });
  clients.push(clientId);
}
console.log(JSON.stringify(clients));
process.exit(0);
