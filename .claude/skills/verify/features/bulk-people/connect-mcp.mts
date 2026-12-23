// Register disposable clients on the local core, then consent as Verify Owner.
import { createHash, randomBytes } from 'node:crypto';

const [origin, workspaceId, ...names] = process.argv.slice(2);
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin) || !workspaceId || !names.length)
  throw new Error('Expected a loopback verify URL, workspace id and client names');

async function rpc(kind: string, path: string, args: unknown) {
  const res = await fetch(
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

const write = names[0] === '--write';
if (write) names.shift();
const clients: string[] = [];
for (const [i, name] of names.entries()) {
  const redirectUri = `http://127.0.0.1:${40001 + i}/callback`;
  const reg = await fetch(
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
    requestedScope: write ? 'read write' : 'read',
    workspaceId,
    scope: write ? 'write' : 'read',
  });
  clients.push(clientId);
}
console.log(JSON.stringify(clients));
process.exit(0);
