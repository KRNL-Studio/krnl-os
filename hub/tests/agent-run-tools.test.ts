// What a run's agent may use: every Atlas tool but private history, for Codex and Claude Code alike,
// and a shell inside each CLI's own sandbox.
import { expect, test } from 'vitest';
import { createTools, runPresets, runTools } from '../public/agent/atlas-tools.mjs';

const presets = runPresets('/kit/atlas-mcp.mjs', '/usr/bin/node');

test('a run gets every Atlas tool except the owner’s history', () => {
  const all = createTools().map((t) => t.name);
  const tools = runTools();
  expect(tools).toEqual(all.filter((n) => !n.includes('history')));
  expect(tools).toEqual(expect.arrayContaining(['atlas_summon', 'atlas_knowledge_search', 'atlas_db_query', 'atlas_folders', 'atlas_file_read']));
});

test('Codex runs are offered every run tool', () => {
  const cmd = presets.codex('codex');
  const enabled = cmd.find((x) => x.startsWith('mcp_servers.atlas.enabled_tools='))!;
  expect(JSON.parse(enabled.split('=').slice(1).join('='))).toEqual(runTools());
  for (const t of runTools()) expect(cmd).toContain(`mcp_servers.atlas.tools.${t}.approval_mode="approve"`);
  expect(cmd.slice(cmd.indexOf('--sandbox'), cmd.indexOf('--sandbox') + 2)).toEqual(['--sandbox', 'workspace-write']);
});

test('Claude Code runs can use Bash, inside its sandbox, as well as every Atlas tool', () => {
  const cmd = presets.claude('claude');
  expect(cmd[cmd.indexOf('--allowedTools') + 1]).toBe('mcp__atlas');
  expect(JSON.parse(cmd[cmd.indexOf('--settings') + 1])).toEqual({ sandbox: { enabled: true, autoAllowBashIfSandboxed: true } });
  expect(cmd[cmd.indexOf('--permission-mode') + 1]).toBe('acceptEdits');
});
