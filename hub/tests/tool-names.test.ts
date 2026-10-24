// The MCP server is `krnl-os` and its tools carry no product prefix, so Claude shows "krnl-os: issue".
// The old atlas_<tool> names still answer, unlisted, until 2027-01-31 (approved by Rohit): sessions and
// scripts written before the rename keep working, and nothing a person or agent reads still names them.
import { expect, test } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createTools, findTool, runPresets, runTools, SERVER, SERVER_TITLE } from '../public/agent/atlas-tools.mjs';

/** Every tool the server listed before the rename. */
const OLD_NAMES = [
  'atlas_db_list',
  'atlas_db_templates',
  'atlas_db_forms',
  'atlas_db_schema',
  'atlas_db_query',
  'atlas_db_rows_add',
  'atlas_db_import_sheet',
  'atlas_db_rows_update',
  'atlas_db_row_page',
  'atlas_db_create',
  'atlas_db_property_add',
  'atlas_checkin',
  'atlas_done',
  'atlas_post',
  'atlas_messages',
  'atlas_thread',
  'atlas_resolve',
  'atlas_delete_message',
  'atlas_issues',
  'atlas_issue',
  'atlas_issue_add',
  'atlas_issue_update',
  'atlas_issue_comment',
  'atlas_work_queue',
  'atlas_work_result',
  'atlas_projects',
  'atlas_project_add',
  'atlas_members',
  'atlas_folders',
  'atlas_folder_add',
  'atlas_file',
  'atlas_channel_add',
  'atlas_docs',
  'atlas_doc_read',
  'atlas_doc_write',
  'atlas_boards',
  'atlas_board_read',
  'atlas_board_create',
  'atlas_board_add',
  'atlas_board_image',
  'atlas_search_history',
  'atlas_history_session',
  'atlas_knowledge_search',
  'atlas_knowledge_fetch',
  'atlas_docs_page',
  'atlas_doc_details',
  'atlas_doc_metadata',
  'atlas_doc_move',
  'atlas_doc_revisions',
  'atlas_doc_restore',
  'atlas_knowledge_import',
  'atlas_knowledge_export',
  'atlas_file_read',
  'atlas_summon',
  'atlas_runs',
];
/** The browser page's own tools (src/knowledge/webMcp.ts) were prefixed too. */
const OLD_PAGE_NAMES = ['atlas_page_search', 'atlas_page_open', 'atlas_page_read', 'atlas_page_propose_edit'];

test('the server is krnl-os, titled KRNL OS', () => {
  expect(SERVER).toBe('krnl-os');
  expect(SERVER_TITLE).toBe('KRNL OS');
});

test('every tool is listed by its bare name, and every old name still finds it', () => {
  const tools = createTools();
  const names = tools.map((t) => t.name);
  expect(names.filter((n) => /^atlas/.test(n))).toEqual([]);
  expect(new Set(names).size).toBe(names.length);
  for (const old of OLD_NAMES) {
    const now = old.replace(/^atlas_/, '');
    expect(names, old).toContain(now);
    expect(findTool(tools, old)?.name, old).toBe(now);
    expect(findTool(tools, now)?.name, now).toBe(now);
  }
  expect(findTool(tools, 'atlas_nothing')).toBeUndefined();
  expect(findTool(tools, 'nothing')).toBeUndefined();
});

test('an old name is an alias of exactly one tool, and the hub action is the same as before', () => {
  const tools = createTools();
  for (const tool of tools) {
    expect(tool.aliases, tool.name).toEqual([`atlas_${tool.name}`]);
    expect(
      tools.filter((t) => t.aliases.includes(`atlas_${tool.name}`)),
      tool.name,
    ).toHaveLength(1);
  }
  const actions = Object.fromEntries(tools.map((t) => [t.name, t.action]));
  expect(actions).toMatchObject({
    checkin: 'checkin',
    issue_update: 'issue_update',
    search_history: 'history_search',
    doc_read: 'doc_read',
    knowledge_search: 'knowledge_search',
  });
});

test('a run is offered the server under its new name, in both CLIs', () => {
  const presets = runPresets('/kit/atlas-mcp.mjs', '/usr/bin/node');
  const codex = presets.codex('codex').join('\n');
  const claude = presets.claude('claude').join('\n');
  expect(codex).toContain('mcp_servers.krnl-os.enabled=true');
  expect(codex).not.toMatch(/mcp_servers\.atlas/);
  expect(claude).toContain('mcp__krnl-os');
  expect(claude).toContain('"mcpServers":{"krnl-os"');
  expect(claude).not.toMatch(/mcp__atlas|"atlas"/);
  expect(runTools().some((n) => n.startsWith('atlas_'))).toBe(false);
});

// What people and agents read must not send them to a name that is going away. Tests are left out:
// they use the old names on purpose, to show that they still work.
const REPO = path.resolve(import.meta.dirname, '../..');
const ROOTS = [
  'hub/src',
  'hub/server',
  'hub/convex',
  'hub/public/agent',
  'hub/scripts',
  'hub/AGENTS.md',
  'docs',
  'README.md',
  '.claude/skills',
];
const SKIP_DIR = new Set(['node_modules', '_generated', 'dist', '.vercel', 'api']);
const TEXT = /\.(ts|tsx|mjs|mts|md|sh|ps1|html)$/;
const OLD = new RegExp(`\\b(${[...OLD_NAMES, ...OLD_PAGE_NAMES].sort((a, b) => b.length - a.length).join('|')})\\b`);

function* files(entry: string): Generator<string> {
  const full = path.join(REPO, entry);
  if (!fs.existsSync(full)) return;
  if (fs.statSync(full).isFile()) return void (yield entry);
  for (const child of fs.readdirSync(full, { withFileTypes: true })) {
    if (
      child.isDirectory()
        ? !SKIP_DIR.has(child.name)
        : TEXT.test(child.name) && !/\.(test|performance)\./.test(child.name)
    )
      yield* files(path.join(entry, child.name));
  }
}

test('no page, message, prompt or doc still tells anyone to use an atlas_ tool name', () => {
  const found: string[] = [];
  let scanned = 0;
  for (const root of ROOTS)
    for (const file of files(root)) {
      scanned++;
      fs.readFileSync(path.join(REPO, file), 'utf8')
        .split('\n')
        .forEach((line, i) => OLD.test(line) && found.push(`${file}:${i + 1}: ${line.trim().slice(0, 120)}`));
    }
  expect(scanned).toBeGreaterThan(100);
  expect(found).toEqual([]);
});
