// The merged tools (atlas-tools.mjs `families`): one listed tool stands for a family, and `op` or `what` says which.
// The core's own copy of these rules is krnl-mcp/src/merged.rs, held to the same catalogue by its tests.
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { expect, test } from 'vitest';
import { createTools, listTools, mergedCall, mergedTools, runTools } from '../public/agent/atlas-tools.mjs';

const all = createTools();
const listed = listTools(all);

test('a device is shown one tool for each family, and every tool can still be called', () => {
  const merged = mergedTools();
  const behind = new Set(merged.flatMap((m) => m.ops.map((o) => o.tool)));
  const names = listed.map((t) => t.name);
  expect(names).toHaveLength(new Set(names).size);
  expect([...names].sort()).toEqual(
    [...all.map((t) => t.name).filter((n) => !behind.has(n)), ...merged.map((m) => m.name)].sort(),
  );
  for (const m of merged) {
    expect(all.some((t) => t.name === m.name), m.name).toBe(false);
    for (const o of m.ops) {
      const args = Object.fromEntries(o.takes.map((a) => [a, 'x']));
      expect(mergedCall(all, m.name, { [m.arg]: o.op, ...args })).toEqual({ name: o.tool, args });
      expect(mergedCall(all, o.tool, args)).toEqual({ name: o.tool, args });
    }
  }
});

test('with one op left that tool is listed itself, and a tool in two families is never lost', () => {
  const only = (...names: string[]) => listTools(all.filter((t) => names.includes(t.name))).map((t) => t.name);
  expect(only('db_view_save')).toEqual(['db_view_save']);
  expect(only('db_schema', 'db_row_page')).toEqual(['db_read', 'db_row_page']);
  expect(only('db_row_move', 'db_row_page')).toEqual(['db_row_page', 'db_row']);
  expect(only('db_schema', 'db_row_move', 'db_row_page')).toEqual(['db_read', 'db_row']);
});

test('nothing a device or a run is shown names a tool that it is not shown', () => {
  for (const tools of [listed, ...['edit', 'chat'].map((l) => listTools(all.filter((t) => runTools(l).includes(t.name))))]) {
    const names = new Set(tools.map((t) => t.name));
    const hidden = all.map((t) => t.name).filter((n) => !names.has(n) && n.startsWith('db_'));
    for (const t of tools) {
      const words = new Set(JSON.stringify([t.description, t.inputSchema]).split(/\W+/));
      expect(hidden.filter((n) => words.has(n)), t.name).toEqual([]);
    }
  }
});

test("the kit's server lists the merged tools, and judges a call to one as the call it stands for", () => {
  const server = path.resolve(import.meta.dirname, '../public/agent/atlas-mcp.mjs');
  const call = (id: number, name: string, args: object) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
  const lines = [
    { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    call(2, 'db_view', { op: 'drop' }),
    call(3, 'db_read', { what: 'row', database: 'd', row: 'r', markdown: 'no' }),
    call(4, 'db_row', { op: 'attach_file', database: 'd', row: 'r', property: 'Files', path: '/etc/hosts' }),
    // This gets as far as the hub, which is not configured here, by either name.
    call(5, 'db_row', { op: 'move', database: 'd', row: 'r', parent: null }),
    call(6, 'db_row_move', { database: 'd', row: 'r', parent: null }),
  ];
  const { stdout } = spawnSync(process.execPath, [server], {
    input: lines.map((l) => JSON.stringify(l)).join('\n') + '\n',
    env: { ...process.env, ATLAS_URL: '', ATLAS_KEY: '', ATLAS_RUN_ID: 'r1', ATLAS_RUN_TOKEN: '', ATLAS_RUN_LEVEL: 'chat', ATLAS_CONFIG: '/nonexistent/agent.json' },
    encoding: 'utf8',
    timeout: 10_000,
  });
  const replies = stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const said = (id: number) => replies.find((r) => r.id === id).result.content[0].text;
  const shown = replies.find((r) => r.id === 1).result.tools as { name: string; inputSchema: { properties: { op: { enum: string[] } } } }[];
  expect(Object.keys(shown[0])).toEqual(['name', 'description', 'inputSchema']);
  // A chat run reads no file of the device, by any name.
  expect(shown.find((t) => t.name === 'db_row')!.inputSchema.properties.op.enum).not.toContain('attach_file');
  expect(said(4)).toBe('Error: Unknown tool: db_row_file');
  expect(said(2)).toBe('Error: db_view needs op, one of: save, delete.');
  expect(said(3)).toBe('Error: db_read with what row does not take "markdown". It takes: database, row.');
  expect(said(5)).toMatch(/KRNL OS is not configured/);
  expect(said(5)).toBe(said(6));
});

// Claude Code keeps the first 2 KB of a server's instructions and of each tool's description, and drops the rest
// without a word.
test('an app that keeps 2 KB of a text loses none of ours', () => {
  const server = path.resolve(import.meta.dirname, '../public/agent/atlas-mcp.mjs');
  const { stdout } = spawnSync(process.execPath, [server], {
    input: ['initialize', 'tools/list'].map((method, id) => JSON.stringify({ jsonrpc: '2.0', id, method, params: {} })).join('\n') + '\n',
    env: { ...process.env, ATLAS_RUN_ID: '', ATLAS_RUN_TOKEN: '', ATLAS_RUN_LEVEL: '', ATLAS_CONFIG: '/nonexistent/agent.json' },
    encoding: 'utf8',
    timeout: 10_000,
  });
  const [begun, listed] = stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l).result);
  const bytes = (text: string) => new TextEncoder().encode(text).length;
  expect(bytes(begun.instructions)).toBeLessThan(2048);
  const tools = listed.tools as { name: string; description: string }[];
  expect(tools.length).toBeGreaterThan(100);
  expect(tools.filter((t) => bytes(t.description) >= 2048).map((t) => t.name)).toEqual([]);
});
