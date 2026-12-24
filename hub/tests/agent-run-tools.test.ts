// What a run's agent may use: every KRNL OS tool but private history and deleting for good (messages too), for Codex and Claude Code alike,
// and a shell inside each CLI's own sandbox.
import { expect, test } from 'vitest';
import { createTools, listTools, runPresets, runTools } from '../public/agent/atlas-tools.mjs';

const presets = runPresets('/kit/atlas-mcp.mjs', '/usr/bin/node');
/** What a run is shown: a merged tool stands for its family. */
const shown = (level?: string) => {
  const may = runTools(level);
  return listTools(createTools().filter((t) => may.includes(t.name))).map((t) => t.name);
};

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
  expect(JSON.parse(enabled.split('=').slice(1).join('='))).toEqual(shown());
  for (const t of shown()) expect(cmd).toContain(`mcp_servers.krnl-os.tools.${t}.approval_mode="approve"`);
  expect(cmd.slice(cmd.indexOf('--sandbox'), cmd.indexOf('--sandbox') + 2)).toEqual(['--sandbox', 'workspace-write']);
});

test('Claude Code runs can use Bash, inside its sandbox, as well as every KRNL OS tool', () => {
  const cmd = presets.claude('claude');
  expect(cmd[cmd.indexOf('--allowedTools') + 1]).toBe('mcp__krnl-os');
  expect(JSON.parse(cmd[cmd.indexOf('--settings') + 1])).toEqual({ sandbox: { enabled: true, autoAllowBashIfSandboxed: true } });
  expect(cmd[cmd.indexOf('--permission-mode') + 1]).toBe('acceptEdits');
});

// A chat run (KOB-11) has the KRNL OS tools and nothing else: no shell, no files, no other MCP server or setting of the owner's.
const chat = runPresets('/kit/atlas-mcp.mjs', '/usr/bin/node', 'chat');

test('a chat run is offered no tool that reads the device’s files', () => {
  expect(runTools('chat')).toEqual(runTools().filter((n) => n !== 'board_image' && n !== 'db_row_file'));
  expect(runTools()).toEqual(expect.arrayContaining(['board_image', 'db_row_file']));
});

test('Claude Code chat runs have no built-in tools, no sandbox to ask for, and none of the owner’s settings', () => {
  const cmd = chat.claude('claude');
  expect(cmd.slice(cmd.indexOf('--tools'), cmd.indexOf('--tools') + 2)).toEqual(['--tools', '']);
  expect(cmd).toContain('--restricted');
  expect(cmd).toContain('--strict-mcp-config');
  expect(cmd[cmd.indexOf('--permission-mode') + 1]).toBe('dontAsk');
  expect(cmd[cmd.indexOf('--allowedTools') + 1]).toBe('mcp__krnl-os');
  expect(cmd).not.toContain('--settings');
  expect(cmd.join(' ')).not.toMatch(/acceptEdits|bypassPermissions|Bash/);
});

test('Codex chat runs have a read-only sandbox, none of the owner’s config, and every feature that reaches the machine off', () => {
  const cmd = chat.codex('codex');
  expect(cmd.slice(cmd.indexOf('--sandbox'), cmd.indexOf('--sandbox') + 2)).toEqual(['--sandbox', 'read-only']);
  expect(cmd).toContain('--ignore-user-config');
  expect(cmd).toContain('web_search="disabled"');
  for (const f of ['shell_tool', 'unified_exec', 'code_mode_host', 'view_image', 'browser_use', 'computer_use', 'apps', 'plugins', 'multi_agent']) {
    expect(cmd).toContain(`features.${f}=false`);
  }
  // As config, which a Codex without one of them ignores: --disable refuses a feature it does not know.
  expect(cmd).not.toContain('--disable');
  const enabled = cmd.find((x) => x.startsWith('mcp_servers.krnl-os.enabled_tools='))!;
  expect(JSON.parse(enabled.split('=').slice(1).join('='))).toEqual(shown('chat'));
  for (const preset of [presets.codex('codex'), cmd]) expect(preset.join(' ')).toContain('"ATLAS_RUN_LEVEL"');
});

// krnld builds the same command lines, and its test holds them to this file. After changing a tool, run
// `npx vitest run tests/agent-run-tools.test.ts -u` and commit it.
test("krnld's copy of the command lines is up to date", async () => {
  const lines = Object.fromEntries(
    (['edit', 'chat'] as const).map((level) => {
      const p = runPresets('/k/atlas-mcp.mjs', '/usr/bin/node', level);
      return [level, { claude: p.claude('/usr/bin/claude'), codex: p.codex('/usr/bin/codex') }];
    }),
  );
  await expect(`${JSON.stringify(lines)}\n`).toMatchFileSnapshot(
    '../../krnl/crates/krnld/src/runner/testdata/presets.json',
  );
});
