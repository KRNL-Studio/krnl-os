// A second local caller for journeys which drive only the owner's page.
import { createHash } from 'node:crypto';

const [base, name, kind, fn, json = '{}'] = process.argv.slice(2);
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(base) || !name || !['query', 'mutation', 'action'].includes(kind) || !fn)
  throw new Error('Expected the loopback verify URL, name, kind, function and arguments');
const person = [...createHash('sha256').update(name).digest().subarray(0, 16)].map((b) => String.fromCharCode(97 + b % 26)).join('');

async function call(k: string, f: string, args: unknown) {
  const res = await fetch(base + '/api/rpc', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer dev:' + person },
    body: JSON.stringify({ calls: [{ kind: k, path: f, args }] }),
  });
  if (!res.ok) throw new Error(`${f}: HTTP ${res.status}`);
  const [r] = (await res.json()).results;
  if (r.status !== 'success') throw new Error(`${f}: ${r.errorMessage}`);
  return r.value;
}

await call('mutation', 'users:ensure', { name });
await call('mutation', 'users:rename', { name });
console.log(JSON.stringify(await call(kind!, fn, JSON.parse(json)) ?? null));
process.exit(0);
