// What a run's agent may use: every KRNL OS tool but private history and deleting for good (messages too), for Codex and Claude Code alike,
// and a shell inside each CLI's own sandbox.
import { expect, test } from 'vitest';
import { createTools, runPresets, runTools } from '../public/agent/atlas-tools.mjs';

const presets = runPresets('/kit/atlas-mcp.mjs', '/usr/bin/node');

test('a run gets every KRNL OS tool except the owner’s history and deleting for good, chat messages included (KOB-35)', () => {
  const all = createTools().map((t) => t.name);
  const tools = runTools();
  expect(tools).toEqual(all.filter((n) => !n.includes('history') && n !== 'delete_forever' && n !== 'delete_message'));
  expect(all).toEqual(expect.arrayContaining(['delete_forever', 'delete_message']));
  expect(tools).toEqual(expect.arrayContaining(['summon', 'knowledge_search', 'db_query', 'folders', 'file_read']));
});

test('Codex runs are offered every run tool', () => {
  const cmd = presets.codex('codex');
  const enabled = cmd.find((x) => x.startsWith('mcp_servers.krnl-os.enabled_tools='))!;
  expect(JSON.parse(enabled.split('=').slice(1).join('='))).toEqual(runTools());
  for (const t of runTools()) expect(cmd).toContain(`mcp_servers.krnl-os.tools.${t}.approval_mode="approve"`);
  expect(cmd.slice(cmd.indexOf('--sandbox'), cmd.indexOf('--sandbox') + 2)).toEqual(['--sandbox', 'workspace-write']);
});

test('Claude Code runs can use Bash, inside its sandbox, as well as every KRNL OS tool', () => {
  const cmd = presets.claude('claude');
  expect(cmd[cmd.indexOf('--allowedTools') + 1]).toBe('mcp__krnl-os');
  expect(JSON.parse(cmd[cmd.indexOf('--settings') + 1])).toEqual({ sandbox: { enabled: true, autoAllowBashIfSandboxed: true } });
  expect(cmd[cmd.indexOf('--permission-mode') + 1]).toBe('acceptEdits');
});
