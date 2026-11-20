// KOB-13: a device's key makes its tools' agents at that device, and no other names. Sessions used to invent a name
// each (claude-code@rog (styles lead), sol · integrator), and every one stayed a member.
import { expect, test } from 'vitest';
import { api } from './_generated/api';
import { setup, signIn } from '../tests/setup';

async function world() {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const ws = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Names' });
  const pair = async (label: string, device: string, invited = false) => {
    const { code } = await owner.mutation(api.keys.startPairing, {
      workspaceId: ws,
      label,
      ...(invited ? { invited } : {}),
    });
    const r = await t.fetch('/api/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, device, found: [{ name: 'claude-code', ready: true }] }),
    });
    return ((await r.json()) as { result: { key: string } }).result.key;
  };
  const call = async (key: string, agent: string) => {
    const r = await t.fetch('/api/agent', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ agent, action: 'checkin', args: {} }),
    });
    const out = (await r.json()) as { result?: { you: string }; error?: { message: string } };
    return out.error ? out.error.message : out.result!.you;
  };
  const agents = async () =>
    (await owner.query(api.members.list, { workspaceId: ws }))
      .filter((m) => m.member.kind === 'agent')
      .map((m) => m.member.name)
      .sort();
  return { t, owner, ws, pair, call, agents };
}

test("a device's key makes its tools' agents at that device, and refuses any other name", async () => {
  const w = await world();
  const key = await w.pair('ROG', 'rog');
  expect(await w.call(key, 'claude-code@rog')).toBe('claude-code@rog');
  expect(await w.call(key, 'codex@rog')).toBe('codex@rog');
  expect(await w.call(key, 'feed@rog')).toBe('feed@rog');

  for (const invented of [
    'claude-code@rog (styles lead)',
    'claude-code@rog-beta-vision',
    'sol · integrator',
    'sol-atlas-diary@rog',
    'codex@macbook',
  ]) {
    expect(await w.call(key, invented)).toMatch(
      new RegExp(
        `^${invented.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} is not an agent on this device, and a device's key does not make up names\\. It speaks as .*claude-code@rog.*Use the name of the tool at the device, like claude-code@rog`,
      ),
    );
  }
  expect(await w.agents()).toEqual(['claude-code@rog', 'codex@rog', 'feed@rog']);
});

test("the pairing reply's first call works for a device's key and for an invited one (kob-479)", async () => {
  const w = await world();
  const first = async (label: string, device: string, invited: boolean) => {
    const { code } = await w.owner.mutation(api.keys.startPairing, { workspaceId: w.ws, label, ...(invited ? { invited } : {}) });
    const paired = await w.t.fetch('/api/pair', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, device }) });
    const { result } = (await paired.json()) as { result: { key: string; agent: string; next: string; mcp: { headers: Record<string, string> }; api: { body: { agent: string } } } };
    expect(result.api.body.agent).toBe(result.agent);
    expect(result.mcp.headers['X-Atlas-Agent']).toBe(result.agent);
    expect(result.next).toContain(`as "${result.agent}"`);
    const r = await w.t.fetch('/api/agent', { method: 'POST', headers: { 'authorization': `Bearer ${result.key}`, 'content-type': 'application/json' }, body: JSON.stringify(result.api.body) });
    return { agent: result.agent, you: ((await r.json()) as { result?: { you: string } }).result?.you };
  };
  // A device's key speaks as a tool at the device, whatever the pairing was labelled.
  expect(await first('Rohit’s ROG', 'ROG', false)).toEqual({ agent: 'agent@rog', you: 'agent@rog' });
  // An invited key speaks as the name it was invited under.
  expect(await first('Grok', 'grok', true)).toEqual({ agent: 'Grok', you: 'Grok' });
});

test('the names a device already has keep working, and a named agent added on the Agents page answers on its key', async () => {
  const w = await world();
  const key = await w.pair('ROG', 'rog');
  await w.call(key, 'claude-code@rog');
  const members = await w.owner.query(api.members.list, { workspaceId: w.ws });
  const host = members.find((m) => m.member.name === 'claude-code@rog')!.member._id;
  await w.owner.mutation(api.agents.createAgent, { workspaceId: w.ws, name: 'Scout', hostId: host });
  expect(await w.call(key, 'Scout')).toBe('Scout');
  expect(await w.call(key, 'claude-code@rog')).toBe('claude-code@rog');
});

test('an invited key is its one identity', async () => {
  const w = await world();
  const key = await w.pair('Grok', 'grok-cloud', true);
  expect(await w.call(key, 'Grok Bot')).toBe('Grok Bot');
  expect(await w.call(key, 'Grok Bot 2')).toBe('This key is Grok Bot. It cannot speak as a new name, Grok Bot 2.');
});

test('a key made by hand keeps its first name, makes only its tools at that device after it, and invents nothing (KOB-13)', async () => {
  const w = await world();
  const { key } = await w.owner.mutation(api.keys.create, { workspaceId: w.ws, label: 'Studio' });
  expect(await w.call(key, 'codex@studio')).toBe('codex@studio');
  expect(await w.call(key, 'claude-code@studio')).toBe('claude-code@studio');
  for (const invented of ['claude-code@studio (styles lead)', 'sol · integrator', 'codex@macbook'])
    expect(await w.call(key, invented)).toMatch(/is not an agent on this device, and a device's key does not make up names\. It speaks as .*codex@studio.*like claude-code@studio/);

  // A bot's key is its one name.
  const { key: bot } = await w.owner.mutation(api.keys.create, { workspaceId: w.ws, label: 'Outreach' });
  expect(await w.call(bot, 'Outreach Bot')).toBe('Outreach Bot');
  expect(await w.call(bot, 'Outreach Bot 2')).toBe('This key is Outreach Bot. It cannot speak as a new name, Outreach Bot 2. Add a named agent on the Agents page.');
  expect(await w.agents()).toEqual(['Outreach Bot', 'claude-code@studio', 'codex@studio']);
});
