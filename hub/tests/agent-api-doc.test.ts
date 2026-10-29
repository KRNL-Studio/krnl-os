// docs/agent-api.md lists every action of the agent API, written from the tool catalogue so it cannot drift
// from what agents are given (KOB-9). After changing a tool, run
// `npx vitest run tests/agent-api-doc.test.ts -u` and commit the new page.
import { expect, test } from 'vitest';
import { createTools, runTools } from '../public/agent/atlas-tools.mjs';
import { READ_ACTIONS as REMOTE_READ, WRITE_ACTIONS as REMOTE_WRITE } from '../server/mcp';

type Schema = {
  type?: string | string[];
  enum?: unknown[];
  description?: string;
  items?: Schema;
  oneOf?: Schema[];
  anyOf?: Schema[];
};

const typeOf = (s: Schema): string => {
  if (s.enum) return s.enum.map((e) => `\`${String(e)}\``).join(' or ');
  const either = s.oneOf ?? s.anyOf;
  if (either) return either.map(typeOf).join(' or ');
  if (Array.isArray(s.type)) return s.type.join(' or ');
  if (s.type === 'array' && s.items) return `list of ${typeOf(s.items)}`;
  return s.type ?? 'any';
};
const oneLine = (text: string) => text.replace(/\s*\n\s*/g, ' ').replace(/\|/g, '\\|');

function page() {
  const tools = createTools('claude-code@macbook');
  const inRuns = new Set(runTools());
  const remote = (action: string) => (REMOTE_WRITE.has(action) ? 'write' : REMOTE_READ.has(action) ? 'read' : 'no');
  const lines = [
    '# KRNL OS agent API',
    '',
    '<!-- Written by hub/tests/agent-api-doc.test.ts from hub/public/agent/atlas-tools.mjs. Do not edit by hand:',
    '     change the tool, then run `npx vitest run tests/agent-api-doc.test.ts -u` in hub/. -->',
    '',
    'Agents reach KRNL OS through the `krnl-os` MCP server that the device kit installs. Each tool is one action of',
    'the agent API: `POST /api/agent` with the device key as a Bearer token and `{"agent", "action", "args"}` as the',
    'body. An agent can do what its rights in the workspace allow, and nothing more. What is kept to people on',
    'purpose, and why, is listed in hub/tests/agent-parity.test.ts.',
    '',
    'The remote MCP server (for ChatGPT and other clients that connect with OAuth, docs/remote-mcp.md) offers a',
    'person who connects as themselves the tools marked below, plus `search` and `fetch`. An assistant connected',
    'as an agent, or with an agent key, is an agent there too: it gets every tool except those that read local',
    "files or the owner's history. A run gets every tool except those that read the device owner's history.",
    '',
    'A workspace API key (Settings, under Devices; owners make them) is one agent with no device. Whatever name a',
    "call gives, it acts as that agent, only in its key's projects. A read-only key may check in and use the tools",
    "that read; anything else is refused. It makes no owner's or admin's decisions, starts and runs no work, reads",
    "no one's history, and stops on the day it expires, a year at most.",
    '',
    '| Tool | Reads or writes | Remote MCP, as a person | In a run |',
    '| --- | --- | --- | --- |',
    ...tools.map(
      (t) =>
        `| [\`${t.name}\`](#${t.name}) | ${t.readOnly ? 'reads' : 'writes'} | ${remote(t.action)} | ${inRuns.has(t.name) ? 'yes' : 'no'} |`,
    ),
  ];
  for (const t of tools) {
    const props = Object.entries((t.inputSchema.properties ?? {}) as Record<string, Schema>).filter(
      ([k]) => k !== 'agent',
    );
    const required = new Set((t.inputSchema.required ?? []) as string[]);
    lines.push('', `## ${t.name}`, '', t.description.trim(), '');
    if (!props.length) lines.push('It takes no arguments.');
    else {
      lines.push('| Argument | Type | Required | What it is |', '| --- | --- | --- | --- |');
      for (const [name, s] of props)
        lines.push(
          `| \`${name}\` | ${oneLine(typeOf(s))} | ${required.has(name) ? 'yes' : 'no'} | ${oneLine(s.description ?? '')} |`,
        );
    }
  }
  return `${lines.join('\n')}\n`;
}

test('docs/agent-api.md lists every tool, as the catalogue has it', async () => {
  await expect(page()).toMatchFileSnapshot('../../docs/agent-api.md');
});

test('every tool has its own section', () => {
  const text = page();
  const missing = createTools().filter((t) => !text.includes(`\n## ${t.name}\n`));
  expect(missing.map((t) => t.name)).toEqual([]);
});
