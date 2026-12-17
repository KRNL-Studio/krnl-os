// Rehearsal only. Keep the disposable keys and link separate from the archive and all logs.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export default async ({ state, rpc }) => {
  const { workspaceId, projectId } = state.ids;
  const create = (label) => rpc('mutation', 'keys:create', { workspaceId, label });
  const device = await create('Test computer');
  const revoked = await create('Disconnected computer');
  await rpc('mutation', 'keys:revoke', { keyId: revoked.id });
  const scoped = await rpc('mutation', 'keys:createWorkspaceKey', {
    workspaceId, name: 'Test reader', projectIds: [projectId], level: 'read', days: 1,
  });
  const databaseId = await rpc('mutation', 'databases:create', { workspaceId, projectId, name: 'Enquiries' });
  const formId = await rpc('mutation', 'databaseForms:save', {
    databaseId, name: 'Contact us', fields: [{ propertyId: 'title', label: 'Subject', help: '', required: true }],
    defaults: {}, thankYou: 'Enquiry received.',
  });
  await rpc('mutation', 'databaseForms:publish', { databaseId, formId, enabled: true });
  const [{ token }] = await rpc('query', 'databaseForms:list', { databaseId });
  const fixture = { device: device.key, revoked: revoked.key, scoped: scoped.key, token, databaseId };
  fs.writeFileSync(process.env.MOVE_FIXTURE, JSON.stringify(fixture), { flag: 'wx', mode: 0o600 });
};

export async function checkMove(url, owner, file, lines, dir) {
  const { device, revoked, scoped, token, databaseId } = JSON.parse(fs.readFileSync(file, 'utf8'));
  const archive = JSON.stringify(lines);
  const logs = ['export.log', 'footer.txt', 'import.txt', 'counts.txt', 'spot.txt']
    .map((name) => fs.readFileSync(path.join(dir, name), 'utf8')).join('\n');
  for (const value of [device, revoked, scoped, token]) {
    assert.ok(value && !archive.includes(value), 'a plain credential was exported');
    const hash = createHash('sha256').update(value).digest('hex');
    assert.ok(archive.includes(hash), 'missing credential hash');
    assert.ok(!logs.includes(value) && !logs.includes(hash), 'credential in cutover logs');
  }
  const post = (route, key, body) => fetch(url + route, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
  });
  for (const key of [device, revoked, scoped]) {
    const res = await post('/api/agent', key, { action: 'checkin', agent: 'test@computer', args: {} });
    const body = await res.json();
    if (key === revoked) assert.ok(res.status === 401 && body.error?.code === 'unauthorized', 'expected a revoked key refusal');
    else assert.ok(res.ok && body.result, 'the original key could not check in');
  }
  const link = `${url}/api/forms/${token}`;
  const page = await fetch(link);
  assert.ok(page.ok && (await page.text()).includes('Subject'), 'the original link did not open');
  const answer = await fetch(link, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'Test enquiry' }),
  });
  assert.ok(answer.ok && (await answer.text()).includes('Enquiry received.'), 'submission refused');
  const calls = ['databases:view', 'databaseForms:list'].map((path) => ({
    kind: 'query', path, args: path === 'databases:view' ? { databaseId, request: {} } : { databaseId },
  }));
  const { results } = await (await post('/api/rpc', owner, { calls })).json();
  assert.ok(results[0].value?.rows.some((row) => row.values.title === 'Test enquiry'), 'response was not saved');
  const form = results[1].value?.[0];
  assert.ok(form?.enabled && !('token' in form) && !('tokenHash' in form), 'expected a link with no copyable URL');
  console.log('ok       two original keys accepted, one revoked key refused, one public response saved');
}
