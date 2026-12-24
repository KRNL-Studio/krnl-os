// docs/agent-api.md lists every action of the agent API, written from the tool catalogue so it cannot drift
// from what agents are given (KOB-9). After changing a tool, run
// `npx vitest run tests/agent-api-doc.test.ts -u` and commit the new page.
import { expect, test } from 'vitest';
import { createTools, mergedTools, runTools } from '../public/agent/atlas-tools.mjs';
import { core } from './core';

const protocol = core('Mcp');
const REMOTE_READ = new Set(protocol.read);
const REMOTE_WRITE = new Set(protocol.write);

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

// How a device decides to run the kit it downloads. Kept here, beside the page it is part of; the code it
// describes is hub/public/agent/atlas-kit.mjs (kitTrust), the setup scripts' bootstrap, and
// krnl/crates/krnl-api/src/agent_kit.rs.
const KIT_TRUST = [
  '## How a device trusts its kit',
  '',
  'The device kit (the scripts in `~/.atlas`: the runner, the stdio MCP server, the history import) is code that',
  'runs as the person, keeps running, and updates itself. A device runs a kit only when it is signed by a key it',
  'already trusts, and every file matches the signed manifest. Which key depends on where the device is paired.',
  '',
  '**A hosted KRNL OS (os.krnl.studio).** The production image build signs `/agent/kit.json` with KRNL OS\'s own key',
  '(`hub/scripts/kit-sign.mjs`). Its public half is pinned in `atlas-kit.mjs` and in the setup scripts. A kit',
  'from any address that is not on this computer must carry that signature, with or without a kit key. Nothing',
  'below changes this.',
  '',
  'A hosted `krnl-serve` serves the UI its image was built with',
  '(`krnl/Dockerfile.serve`). Built with `--build-arg KRNL_SIGN_KIT=1` and the same key as the BuildKit secret',
  '`ATLAS_KIT_SIGNING_KEY`, the image signs its kit with `kit-sign.mjs --dir dist-desktop/agent --key-file` and',
  'the core serves `/agent/kit.json` and `/agent/kit.sig` as files. The key is in no layer and no running',
  'process, and the kit carries the time of the build, so an older image brought back serves an older kit that',
  'devices refuse to go back to. An image built without it has no `kit.json`, and Connect a device on it stops',
  'at "kit.json: HTTP 404". Only os.krnl.studio\'s image is signed (`docs/fly.md`). KRNL Cloud\'s are not.',
  '',
  '**KRNL OS on this computer (the desktop app, at 127.0.0.1).** The app cannot hold KRNL OS\'s signing key:',
  'anyone who unpacks the app would then hold it. Being served from 127.0.0.1 proves nothing either. Another',
  'program, or another account on this computer, can listen on the port once the app is closed, and a device',
  'keeps fetching updates from that address for as long as it is paired. So the core vouches for the kit it',
  'ships with a key of its own:',
  '',
  '- The key is an ed25519 key derived from the database key (`Store::derive_secret`), which the OS keychain',
  '  holds. Only this install can make it. It is the same after every restart and on any port, and another',
  '  install, or another profile, has another key.',
  '- The core serves the manifest of the kit files in its own UI folder (`/agent/kit-local.json`, the files named',
  '  in `agent/kit-files.json`), its signature (`/agent/kit-local.sig`) and the public half',
  '  (`/agent/kit-local.pub`). A hosted core serves none of these.',
  '- Connect a device fetches the public half from the core that is showing the page and puts it in the setup',
  '  command: `--kit-key <key>` (`-KitKey` on Windows). The trust comes from the person, who copied the command',
  '  out of their own app, not from whatever answers on the port.',
  '- The setup bootstrap checks `kit-local.json` against that key, and each file against the manifest, before it',
  '  runs anything it downloaded. The runner saves the key in `agent.json` as `kitKey`, and every later update',
  '  (the runner\'s own, `update.sh`, `setup.ps1 -Update`) checks against it.',
  '- A kit key counts only for 127.0.0.1, localhost or [::1]. The scripts refuse one for any other address, and',
  '  a device paired with a hosted KRNL OS keeps checking KRNL OS\'s signature, whatever `agent.json` says.',
  '- Moving a device to another home is not a rollback: the "no older kit" rule compares kits signed by the',
  '  same key only.',
  '',
  'What this does not cover. The first `curl ... | sh` trusts whatever answers on the port at that moment. While',
  'the app is open it holds the port, so that is the core that showed the command. Updating a device by hand (the',
  'command on its card) is the same: `update.sh` comes from the port unchecked, then checks the kit against the',
  'saved key, but not itself. A program that already runs as the same person can change `~/.atlas` directly,',
  'and no signature stops that. A wrong port, or another program on the port later, cannot get a kit run: it',
  'cannot sign with this install\'s key. A device still sends its device key to the address it is paired with,',
  'so pair only with a port your own app shows.',
  '',
  'The core signs whatever kit files are in the UI folder it serves, at the moment it is asked. Its signature',
  'says which install served the kit, not that KRNL OS made those files. So the app\'s folder must not be',
  'writable by another account. A program that can write it as the same person is already outside what any',
  'signature can stop.',
  '',
  'A missing file under `/agent/` is a 404 on every KRNL OS, never the app\'s page in its place.',
];

function page() {
  const tools = createTools();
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
    "On KRNL Cloud, a script that uses Python's built-in `urllib` must send a `User-Agent` of its own, such as",
    "`my-bot/1.0`. Cloudflare refuses that client's default name with 403 and `error code: 1010`.",
    '',
    'The longest answers (`issues`, `checkin`, `messages`, `thread`, `docs_page`, `knowledge_search`, `db_query`) are',
    'made shorter for an AI: empty fields are left out, and so is an id beside a key that every tool takes. A script',
    'gets the whole answer, or the short one with `"lean": true` beside `"args"` in the body.',
    '',
    'A [remote MCP connection](remote-mcp.md) as a person gets the tools marked below, plus `search`, `fetch`,',
    '`channels`, `chat_members`, `inbox` and `wait`. Use `channel_id` for `messages` and `post`, or `reply_to` for a reply.',
    'An agent connection also gets the remote chat tools. It keeps the agent options below, except for local files',
    'and private history. Read-only connections only get read tools. Runs cannot read private history.',
    '',
    'The person who made a connection or key sets what it may change ([permissions](remote-mcp.md#what-each-connection-may-do)).',
    'A call they are asked about answers `{"status": "waiting", "request"}` and changes nothing yet. Pass the request',
    'to `approval` for the answer. A call that is turned off is refused with the code `permission_off`.',
    '',
    'A workspace API key (Settings, under Devices; owners make them) is one agent with no device. Whatever name a',
    "call gives, it acts as that agent, only in its key's projects. A read-only key may check in and use the tools",
    "that read; anything else is refused. It makes no owner's or admin's decisions, starts and runs no work, reads",
    "no one's history, and stops on the day it expires, a year at most.",
    '',
    ...KIT_TRUST,
    '',
    '## Merged tools',
    '',
    'An MCP client lists some of the tools below as one, so an AI has less to read before it starts. `op` (or `what`)',
    'says which is meant, and the other arguments are that tool\'s own. A call to one is that tool\'s call in every',
    'way: the same rights, settings and answer. A connection is shown only the ones it may use, and a family of which',
    'it may use one is listed as that tool. Each tool still answers to its own name, unlisted. `POST /api/agent` takes',
    'the names in the last column as its `action`.',
    '',
    '| Listed as | `op` or `what` | Tool |',
    '| --- | --- | --- |',
    ...mergedTools().flatMap((m) =>
      m.ops.map((o) => `| \`${m.name}\` | \`${o.op}\`${o.op === m.fallback ? ' (when left out)' : ''} | [\`${o.tool}\`](#${o.tool}) |`),
    ),
    '',
    '## Tools',
    '',
    '| Tool | Reads or writes | Remote MCP, as a person | In a run |',
    '| --- | --- | --- | --- |',
    ...tools.map(
      (t) =>
        `| [\`${t.name}\`](#${t.name}) | ${t.readOnly ? 'reads' : 'writes'} | ${remote(t.action)} | ${inRuns.has(t.name) ? 'yes' : 'no'} |`,
    ),
  ];
  for (const t of tools) {
    const props = Object.entries((t.inputSchema.properties ?? {}) as Record<string, Schema>);
    const required = new Set((t.inputSchema.required ?? []) as string[]);
    lines.push('', `## ${t.name}`, '', t.description.trim(), '');
    if (['release_products', 'release_enable', 'release_unlink'].includes(t.name))
      lines.push('See [manual linking and token revocation](go-live.md#link-releases-and-product-docs-by-hand).', '');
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

test('the agent kit recommends the latest burn tracker', () => {
  const install = createTools().find((tool) => tool.name === 'template_install')!;
  expect(install.inputSchema.properties.template.description).toContain('burn-tracker.');
  expect(JSON.stringify(install)).not.toContain('burn-tracker@');
});
