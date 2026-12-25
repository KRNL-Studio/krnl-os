// @vitest-environment node
// Agent conversations over the runner's live connection (public/agent/atlas-runner.mjs), on a real core. The rest
// of them, on a fake hub, are in atlas-runner-sessions.test.ts, which so needs no core.
import { expect, test, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { startCore } from '../scripts/localCore';
import { CODEX_ID, device, servers, stops } from './runnerDevice';

/** The runner at work over its live connection, on a real core. `polls.hold()` keeps what the core answers its polls
 *  from it, until what it returns is called. */
async function liveRunner(says: string) {
  const d = device();
  const core = await startCore(d.dir, '12'.repeat(32));
  stops.push(core.stop);
  const rpc = async (kind: string, name: string, args = {}) => {
    const headers = { 'content-type': 'application/json', authorization: `Bearer ${core.token}` };
    const res = await fetch(`${core.url}/api/rpc`, { method: 'POST', headers, body: JSON.stringify({ calls: [{ kind, path: name, args }] }) });
    const [answer] = ((await res.json()) as { results: { status: string; value: any }[] }).results;
    if (answer.status !== 'success') throw new Error(`${name}: ${JSON.stringify(answer)}`);
    return answer.value;
  };
  await rpc('mutation', 'users:ensure', { name: 'Verify Owner' });
  const workspaceId = await rpc('mutation', 'workspaces:create', { name: 'Studio' });
  const channelId = await rpc('mutation', 'channels:create', { workspaceId, name: 'venues' });
  const { key } = await rpc('mutation', 'keys:create', { workspaceId, label: 'testbox' });

  let held: Promise<void> | null = null;
  let waiting = 0;
  const seen: string[] = []; // what the watch was answered
  const calls: string[] = []; // what the runner asked, in order
  const proxy = http.createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (part: Buffer) => parts.push(part));
    req.on('end', async () => {
      const body = Buffer.concat(parts).toString();
      if (body.startsWith('{"agent"')) {
        const { action, args } = JSON.parse(body) as { action: string; args: { launch?: boolean } };
        calls.push(args.launch ? 'start' : action);
      }
      const headers = Object.fromEntries(Object.entries(req.headers).filter(([name]) => /^(authorization|content-type|x-)/.test(name))) as Record<string, string>;
      const answer = await fetch(core.url + req.url, { method: req.method, headers, ...(body ? { body } : {}) }).catch(() => null);
      const text = (await answer?.text().catch(() => '')) ?? '';
      if (body.includes('"runner_poll"') && held) {
        waiting++;
        await held;
      }
      if (body.includes('agentLive:runnerWatch')) seen.push(text);
      res.writeHead(answer?.status ?? 502, { 'content-type': 'application/json' }).end(text);
    });
  });
  servers.push(proxy);
  await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));

  const config = path.join(d.kit, 'agent.json');
  const url = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  const agents = { claude: { preset: 'claude' }, codex: { preset: 'codex' } };
  fs.writeFileSync(config, JSON.stringify({ url, key, device: 'testbox', agents, dirs: { default: d.work }, autoUpdate: false }), { mode: 0o600 });
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !['CODEX_HOME', 'CLAUDE_CONFIG_DIR'].includes(name)));
  const p = spawn(process.execPath, [path.join(d.kit, 'atlas-runner.mjs'), '--config', config], {
    env: { ...inherited, HOME: d.dir, PATH: `${d.bin}${path.delimiter}${process.env.PATH}`, FAKE_LOG: d.log, FAKE_SAYS: JSON.stringify([says]), FAKE_CODEX_ID: CODEX_ID },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const closed = new Promise((r) => p.on('close', r));
  stops.unshift(async () => (p.kill('SIGTERM'), closed));
  let log = '';
  p.stdout.on('data', (b) => (log += b));
  await vi.waitFor(() => expect(log).toContain('live: waiting for runs'), 20_000);
  return {
    seen,
    calls,
    polls: {
      hold: () => {
        let release = () => {};
        held = new Promise((r) => (release = () => ((held = null), r())));
        return release;
      },
      held: () => waiting,
    },
    /** Asks an agent in chat. Returns the message, and what the agent says to it. */
    async ask(name: string) {
      const members = (await rpc('query', 'members:list', { workspaceId })) as { member: { _id: string; name: string } }[];
      const agent = members.find((m) => m.member.name === name)!.member._id;
      const { id } = await rpc('mutation', 'messages:deliver', { channelId, body: `<@${agent}> hello?`, sendId: randomUUID() });
      const said = async () => (await rpc('query', 'messages:thread', { rootId: id })).replies.filter((r: any) => r.message.authorId === agent).map((r: any) => r.message.body);
      const run = async () => (await rpc('query', 'runs:list', { workspaceId })).find((r: any) => r.run.threadId === id).run._id as string;
      return { said, run };
    },
  };
}

test('a run named by the live connection starts and is answered before a poll says anything', async () => {
  const live = await liveRunner('Hello.');
  live.polls.hold();
  const before = live.calls.length;
  const asked = await live.ask('claude@testbox');
  await vi.waitFor(async () => expect(await asked.said()).toEqual(['Hello.']), 20_000);
  // Nor does the poll go ahead of its permit to start, which would then need a connection of its own.
  expect(live.calls.slice(before, before + 3)).toEqual(['run_claim', 'start', 'runner_poll']);
}, 60_000);

test('a run that comes in while the runner waits for its poll is started when the poll is over', async () => {
  const live = await liveRunner('Hello.');
  const release = live.polls.hold();
  await live.ask('claude@testbox');
  await vi.waitFor(() => expect(live.polls.held()).toBe(1), 20_000);
  // The poll was answered before this one was asked for, so it says nothing of it.
  const second = await live.ask('codex@testbox');
  const run = await second.run();
  await vi.waitFor(() => expect(live.seen.some((text) => text.includes(run))).toBe(true), 20_000);
  release();
  await vi.waitFor(async () => expect(await second.said()).toEqual(['Hello.']), 20_000);
}, 60_000);
