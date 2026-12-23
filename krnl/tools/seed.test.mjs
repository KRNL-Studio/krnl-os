import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { client, fill, noise, plan, random, SEED_KEY, start, writer } from './seed.mjs';

const answer = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers });

test('a size holds its share of everything, and some of each', () => {
  const large = plan('large');
  const small = plan('small');
  assert.equal(small.messages, large.messages * 0.05);
  for (const [name, n] of Object.entries(small)) assert.ok(n > 0, name);
  assert.equal(plan('small', 0).filesMb, 0);
  assert.throws(() => plan('huge'), /small, medium or large/);
});

test('one seed always writes the same work', () => {
  const text = (seed) => {
    const w = writer(random(seed));
    return [w.title(), w.markdown(4000), w.date(), w.length(100), noise(9, w.rnd).toString('hex')].join('\n');
  };
  assert.equal(text(7), text(7));
  assert.notEqual(text(7), text(8));
});

test('calls go 64 to a request, in order, and wait when the core says so', async () => {
  const sizes = [];
  const waits = [];
  const get = async (_, { body }) => {
    const { calls } = JSON.parse(body);
    if (sizes.length === 1 && !waits.length) return answer(429, {}, { 'retry-after': '3' });
    sizes.push(calls.length);
    return answer(200, { results: calls.map((c) => ({ status: 'success', value: c.args.n })) });
  };
  const api = client('http://core', 'token', { get, wait: async (ms) => waits.push(ms) });
  const list = Array.from({ length: 150 }, (_, n) => ({ n }));
  assert.deepEqual(await api.all('mutation', 'x:y', list), list.map((a) => a.n));
  assert.deepEqual(sizes, [64, 64, 22]);
  assert.deepEqual(waits, [3000]);
});

test('a call the core refuses stops the run and is named', async () => {
  const get = async () => answer(200, { results: [{ status: 'error', errorMessage: 'No such project' }] });
  await assert.rejects(client('http://core', 'token', { get }).one('mutation', 'issues:create', {}), /issues:create: No such project/);
});

// The functions it calls change with the app. This is what notices, wherever a core is built.
const bin = process.env.KRNL_SERVE_BIN ?? fileURLToPath(new URL('../target/debug/krnl-serve', import.meta.url));
for (const hosted of [false, true]) {
  test(`a ${hosted ? 'hosted' : 'local'} core takes every kind of work`, { skip: !existsSync(bin) && 'no krnl-serve built' }, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'krnl-seed-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const counts = { projects: 2, folders: 1, agents: 1, channels: 2, messages: 30, issues: 12, pages: 6, tables: 2, rows: 20, boards: 2, sessions: 2, filesMb: 0.2 };
    const core = await start(bin, join(dir, 'krnl.db'), SEED_KEY, { hosted });
    try {
      const api = client(core.url, core.token);
      const made = await fill(api, counts);
      assert.equal(made.issues, counts.issues);
      assert.equal(made.pages, counts.pages);
      assert.ok(made.files > 0);
      const { projects } = await api.one('query', 'workspaces:get', { workspaceId: made.workspaceId });
      assert.equal(projects.length, counts.projects);
      const general = await api.one('query', 'messages:list', { channelId: made.channels[0], paginationOpts: { numItems: 5, cursor: null } });
      assert.ok(general.page.length > 0, 'the channel the app opens on has messages');
    } finally {
      await core.stop();
    }
  });
}
