// KOB-22: every place that tells an agent how to work in KRNL OS says to put the issue key in the PR
// title and to use the branch that claiming an issue returns. KOB-70: and that merging closes the issue,
// unless the title says "Part of".
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { expect, test } from 'vitest';
import { core } from './core';
const AGENT_INSTRUCTIONS = core('Mcp').instructions;

// KOB-70: merging closes the issue, so they also say how to name one without closing it.
// KOB-128: only where a repository is connected, so they say what to do where none is.
const words = /returns a branch name, so use it, and put the issue key in the PR title\. Merging that PR closes the issue if its project has a GitHub repository connected; claiming says when it has not, and then you set the status yourself after the merge\. If it is only part of the issue, write "Part of VAL-3" in its title instead/;

test('the remote MCP instructions for an agent say so', () => {
  expect(AGENT_INSTRUCTIONS).toMatch(words);
});

test("the device kit's MCP server says so when a client connects", () => {
  const server = path.resolve(import.meta.dirname, '../public/agent/atlas-mcp.mjs');
  const { stdout } = spawnSync(process.execPath, [server], {
    input: `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`,
    env: { ...process.env, ATLAS_URL: '', ATLAS_KEY: '', ATLAS_RUN_TOKEN: '', ATLAS_CONFIG: '/nonexistent/agent.json' },
    encoding: 'utf8',
    timeout: 10_000,
  });
  const reply = JSON.parse(stdout.split('\n').filter(Boolean)[0]) as { result: { instructions: string } };
  expect(reply.result.instructions).toMatch(words);
});
