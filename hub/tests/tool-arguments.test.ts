// KOB-69: a tool never ignores an argument it does not define, so an agent never trusts a filter that was not
// applied. KOB-72: the issue tools take `key` as well as `id`. The remote server's side is in server/mcp.test.ts.
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { expect, test } from 'vitest';
import { createTools, unknownArguments } from '../public/agent/atlas-tools.mjs';

const tools = Object.fromEntries(createTools().map((t) => [t.name, t]));

test('every tool lists its arguments, so the check covers all of them', () => {
  for (const tool of createTools()) expect(tool.inputSchema.properties, tool.name).toBeTypeOf('object');
  expect(unknownArguments(tools.issues, { project: 'x', label: 'y', agent: 'claude' })).toEqual([]);
  expect(unknownArguments(tools.issues, { project: 'x', labels: 'y', sort: 'z' })).toEqual(['labels', 'sort']);
});

test('issues takes a label; issue, issue_update and issue_comment take key or id and need neither in the schema', () => {
  expect(tools.issues.inputSchema.properties).toHaveProperty('label');
  for (const name of ['issue', 'issue_update', 'issue_comment']) {
    expect(tools[name].inputSchema.properties, name).toHaveProperty('key');
    expect(tools[name].inputSchema.properties, name).toHaveProperty('id');
    expect(tools[name].inputSchema.required, name).not.toContain('id');
  }
  // The hub reads a topic for history searches, so the tool says so.
  expect(tools.search_history.inputSchema.properties).toHaveProperty('topic');
});

test("the device kit's MCP server refuses an argument a tool does not define, naming it, before calling the hub", () => {
  const server = path.resolve(import.meta.dirname, '../public/agent/atlas-mcp.mjs');
  const lines = [
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'issues', arguments: { project: 'ResumeGuru', labels: 'admin-simplify' } },
    },
    {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'atlas_issue', arguments: { key: 'RES-104', ids: 'x' } },
    },
    // Defined arguments get as far as the hub, which is not configured here.
    {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'issue', arguments: { key: 'RES-104', agent: 'claude' } },
    },
  ];
  const { stdout } = spawnSync(process.execPath, [server], {
    input: lines.map((l) => JSON.stringify(l)).join('\n') + '\n',
    env: { ...process.env, ATLAS_URL: '', ATLAS_KEY: '', ATLAS_RUN_TOKEN: '', ATLAS_CONFIG: '/nonexistent/agent.json' },
    encoding: 'utf8',
    timeout: 10_000,
  });
  const replies = Object.fromEntries(
    stdout
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .map((r) => [r.id, r.result]),
  );
  expect(replies[1]).toMatchObject({
    isError: true,
    content: [
      {
        text: expect.stringMatching(
          /^Error: issues does not take "labels"\. It takes: project, folder, status, assignee, label, open, cursor\.$/,
        ),
      },
    ],
  });
  expect(replies[2]).toMatchObject({
    isError: true,
    content: [{ text: 'Error: issue does not take "ids". It takes: id, key.' }],
  });
  expect(replies[3]).toMatchObject({
    isError: true,
    content: [{ text: expect.stringMatching(/KRNL OS is not configured/) }],
  });
});

test('board tools describe their cards and edits, list neither theme nor ink, and still take a theme', () => {
  const boards = createTools().filter((t) => t.name.startsWith('board'));
  expect(JSON.stringify(boards.map((t) => t.inputSchema))).not.toMatch(/"ink"|"theme"/);
  expect(unknownArguments(tools.board_create, { name: 'Plan', cards: [], theme: 'marker' })).toEqual([]);
  expect(unknownArguments(tools.board_edit, { id: 'b', edits: [], theme: 'marker' })).toEqual(['theme']);
  const card = (tools.board_create.inputSchema.properties as Record<string, { items: { properties: Record<string, unknown>; additionalProperties: boolean } }>).cards.items;
  expect(card.additionalProperties).toBe(false);
  expect(Object.keys(card.properties)).toEqual(expect.arrayContaining(['key', 'checklist', 'parts', 'fill', 'bare', 'textSize', 'x', 'y']));
  const edit = (tools.board_edit.inputSchema.properties as Record<string, { items: { properties: { op: { enum: string[] } } } }>).edits.items;
  expect(edit.properties.op.enum).toEqual(['text', 'items', 'tick', 'style', 'resize', 'move', 'delete', 'add_part', 'remove_part', 'move_part', 'connect', 'disconnect', 'board', 'frame', 'edit_frame', 'remove_frame']);
  expect(tools.board_add.inputSchema.required).toEqual(['id']);
});
