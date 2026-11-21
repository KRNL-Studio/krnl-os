// @vitest-environment node
// How a device's own Claude Code and Codex get the KRNL OS tools as `krnl-os`, and how an old `atlas`
// entry moves over (public/agent/atlas-mcp-register.mjs). The CLIs are stand-ins on PATH that keep the
// servers they are given in a file and record every command line they receive, so each case shows
// exactly what would have been run. Nothing here touches this machine's real registrations.
import { afterEach, describe, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
// @ts-expect-error plain JS module
import { classify, decide, describe as describeEntry, findCli, register } from '../public/agent/atlas-mcp-register.mjs';

const AGENT = path.resolve(import.meta.dirname, '../public/agent');
const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** A stand-in for `claude` and `codex`: `mcp get|add|remove` over a JSON file, printing what the real
 *  ones print (their wording is copied from Claude Code 2.1 and Codex 0.164), and logging each argv. */
const FAKE_CLI = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const who = path.basename(process.argv[1]);
const argv = process.argv.slice(2);
fs.appendFileSync(process.env.STUB_LOG, JSON.stringify([who, ...argv]) + '\\n');
const load = () => { try { return JSON.parse(fs.readFileSync(process.env.STUB_STATE, 'utf8')); } catch { return {}; } };
const [mcp, verb, ...rest] = argv;
if (mcp !== 'mcp') process.exit(2);
const name = rest.find((a, i) => !a.startsWith('-') && !['user', 'local', 'project'].includes(a) && rest[i - 1] !== '--scope' && rest[i - 1] !== '--env');
const servers = load();
if (verb === 'get') {
  const s = servers[name];
  if (!s) { console.error(who === 'claude' ? 'No MCP server named "' + name + '". Configured servers: ' + Object.keys(servers).join(', ') : "Error: No MCP server named '" + name + "' found."); process.exit(1); }
  if (who === 'codex' && rest.includes('--json') && process.env.STUB_OLD_CODEX) { console.error("error: unexpected argument '--json' found"); process.exit(2); }
  if (who === 'codex' && rest.includes('--json')) {
    console.log(JSON.stringify({ name, enabled: s.enabled !== false, disabled_reason: null, transport: { type: 'stdio', command: s.command, args: s.args, env: Object.keys(s.env || {}).length ? s.env : null, env_vars: [], cwd: null } }, null, 2));
  } else if (who === 'codex') {
    console.log([name, '  enabled: ' + (s.enabled !== false), '  transport: stdio', '  command: ' + s.command, '  args: ' + s.args.join(' '), '  cwd: -', '  env: ' + (Object.keys(s.env || {}).length ? Object.entries(s.env).map(([k, v]) => k + '=' + v).join(', ') : '-'), '  remove: codex mcp remove ' + name].join('\\n'));
  } else {
    console.log([name + ':', '  Scope: ' + (s.scope || 'User config (available in all your projects)'), '  Status: ✔ Connected', '  Type: stdio', '  Command: ' + s.command, '  Args: ' + s.args.join(' '), '  Environment:', ...Object.entries(s.env || {}).map(([k, v]) => '    ' + k + '=' + v), '', 'To remove this server, run: claude mcp remove ' + name + ' -s user'].join('\\n'));
  }
} else if (verb === 'add') {
  if (process.env.STUB_FAIL_ADD) { console.error('could not write the config'); process.exit(1); }
  const dash = rest.indexOf('--');
  if (who === 'claude' && servers[name]) { console.error('MCP server ' + name + ' already exists in user config'); process.exit(1); }
  servers[name] = { scope: 'User config (available in all your projects)', command: rest[dash + 1], args: rest.slice(dash + 2), env: {} };
  fs.writeFileSync(process.env.STUB_STATE, JSON.stringify(servers));
} else if (verb === 'remove') {
  if (!servers[name]) { console.error('No MCP server found with name: ' + name); process.exit(1); }
  delete servers[name];
  fs.writeFileSync(process.env.STUB_STATE, JSON.stringify(servers));
} else process.exit(2);
`;

type Server = { scope?: string; command: string; args: string[]; env?: Record<string, string>; enabled?: boolean };
type Machine = {
  dir: string;
  kit: string;
  mcp: string;
  bin: string;
  env: Record<string, string>;
  log: (cli: string) => string[][];
  servers: (cli: string) => Record<string, Server>;
};

/** A temporary home with the kit in ~/.atlas, and stand-in CLIs (only those named) with servers already registered. */
function machine(
  cli: { claude?: Record<string, Server>; codex?: Record<string, Server> },
  kitFolder = '.atlas',
): Machine {
  // Node resolves the subprocess's module path through macOS's temporary directory symlink.
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'atlas-mcp-register-'));
  tempDirs.push(dir);
  const kit = path.join(dir, kitFolder);
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(kit, { recursive: true });
  fs.mkdirSync(bin);
  fs.copyFileSync(path.join(AGENT, 'atlas-mcp-register.mjs'), path.join(kit, 'atlas-mcp-register.mjs'));
  const env: Record<string, string> = {
    HOME: dir,
    PATH: `${bin}${path.delimiter}${path.dirname(process.execPath)}${path.delimiter}/usr/bin${path.delimiter}/bin`,
  };
  for (const [name, servers] of Object.entries(cli)) {
    const file = path.join(bin, name);
    fs.writeFileSync(file, FAKE_CLI, { mode: 0o755 });
    fs.writeFileSync(path.join(dir, `${name}.state.json`), JSON.stringify(servers));
  }
  return {
    dir,
    kit,
    mcp: path.join(kit, 'atlas-mcp.mjs'),
    bin,
    env,
    log: (c) =>
      fs.existsSync(path.join(dir, `${c}.log`))
        ? fs
            .readFileSync(path.join(dir, `${c}.log`), 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((l) => JSON.parse(l))
        : [],
    servers: (c) => JSON.parse(fs.readFileSync(path.join(dir, `${c}.state.json`), 'utf8')),
  };
}

/** `find` and `run` for register(): the stand-ins, run as real processes with execFile. */
function viaStubs(m: Machine, extra: Record<string, string> = {}) {
  return {
    find: (name: string) =>
      fs.existsSync(path.join(m.bin, name)) ? { file: path.join(m.bin, name), pre: [] as string[] } : null,
    run: async (name: string, args: string[]) => {
      const r = spawnSync(path.join(m.bin, name), args, {
        encoding: 'utf8',
        env: {
          ...process.env,
          ...m.env,
          STUB_STATE: path.join(m.dir, `${name}.state.json`),
          STUB_LOG: path.join(m.dir, `${name}.log`),
          ...extra,
        },
      });
      return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
    },
  };
}

const ours = (m: Machine, extra: Partial<Server> = {}): Server => ({
  command: 'node',
  args: [m.mcp],
  env: {},
  ...extra,
});

// What each CLI prints for the entry setup.sh has always made (Claude Code 2.1.310, Codex 0.164.0).
const CLAUDE_TEXT = `atlas:
  Scope: User config (available in all your projects)
  Status: ✔ Connected
  Type: stdio
  Command: node
  Args: /home/rohit/.atlas/atlas-mcp.mjs
  Environment:

To remove this server, run: claude mcp remove atlas -s user`;
const CODEX_TEXT = `atlas
  enabled: true
  transport: stdio
  command: node
  args: /home/rohit/.atlas/atlas-mcp.mjs
  cwd: -
  env: -
  remove: codex mcp remove atlas`;
const CODEX_JSON = JSON.stringify({
  name: 'atlas',
  enabled: true,
  disabled_reason: null,
  transport: {
    type: 'stdio',
    command: 'node',
    args: ['/home/rohit/.atlas/atlas-mcp.mjs'],
    env: null,
    env_vars: [],
    cwd: null,
  },
});
const KIT = '/home/rohit/.atlas/atlas-mcp.mjs';

describe('reading an entry', () => {
  test('the three outputs of a kit-made entry are all ours', () => {
    for (const out of [CLAUDE_TEXT, CODEX_TEXT, CODEX_JSON])
      expect(classify(describeEntry(out), KIT), out).toBe('ours');
  });

  test('another program’s server called atlas is not ours: another script, another command, another scope, a URL, or noise', () => {
    const other = (patch: (s: string) => string) => classify(describeEntry(patch(CLAUDE_TEXT)), KIT);
    expect(other((s) => s.replace('/home/rohit/.atlas/atlas-mcp.mjs', '/home/rohit/atlas/server.js'))).toBe('foreign');
    expect(
      other((s) =>
        s.replace('/home/rohit/.atlas/atlas-mcp.mjs', '/home/rohit/Coding/atlas/hub/public/agent/atlas-mcp.mjs'),
      ),
    ).toBe('foreign'); // a checkout, not the installed kit
    expect(other((s) => s.replace('Command: node', 'Command: python3'))).toBe('foreign');
    expect(
      other((s) =>
        s.replace('Args: /home/rohit/.atlas/atlas-mcp.mjs', 'Args: /home/rohit/.atlas/atlas-mcp.mjs --extra'),
      ),
    ).toBe('foreign');
    expect(
      other((s) => s.replace('User config (available in all your projects)', 'Project config (shared via .mcp.json)')),
    ).toBe('foreign');
    expect(
      other((s) =>
        s.replace('User config (available in all your projects)', 'Local config (private to you in this project)'),
      ),
    ).toBe('foreign');
    expect(other((s) => s.replace('Type: stdio', 'Type: http'))).toBe('foreign');
    expect(describeEntry('atlas:\n  Scope: User config\n  Type: http\n  URL: https://example.com/mcp')).toBeNull();
    expect(describeEntry('')).toBeNull();
    expect(classify(describeEntry('something else entirely'), KIT)).toBe('foreign');
    expect(classify(describeEntry(CODEX_JSON.replace('atlas-mcp.mjs', 'other.mjs')), KIT)).toBe('foreign');
    expect(
      classify(
        describeEntry(
          CODEX_JSON.replace(
            '"args":["/home/rohit/.atlas/atlas-mcp.mjs"]',
            '"args":["/home/rohit/.atlas/atlas-mcp.mjs","--x"]',
          ),
        ),
        KIT,
      ),
    ).toBe('foreign');
  });

  test('an entry with an environment of its own, or switched off, is the kit’s but customised', () => {
    expect(
      classify(
        describeEntry(CLAUDE_TEXT.replace('Environment:', 'Environment:\n    ATLAS_AGENT=claude-code@mine')),
        KIT,
      ),
    ).toBe('customised');
    expect(classify(describeEntry(CODEX_TEXT.replace('env: -', 'env: ATLAS_AGENT=mine')), KIT)).toBe('customised');
    expect(classify(describeEntry(CODEX_TEXT.replace('enabled: true', 'enabled: false')), KIT)).toBe('customised');
    expect(classify(describeEntry(CODEX_JSON.replace('"env":null', '"env":{"ATLAS_AGENT":"mine"}')), KIT)).toBe(
      'customised',
    );
  });

  test('a full path to node counts, and so does a Windows one', () => {
    expect(classify(describeEntry(CLAUDE_TEXT.replace('Command: node', 'Command: /usr/local/bin/node')), KIT)).toBe(
      'ours',
    );
    expect(
      classify(
        describeEntry(CLAUDE_TEXT.replace('Command: node', 'Command: C:\\Program Files\\nodejs\\node.exe')),
        KIT,
      ),
    ).toBe('ours');
  });
});

describe('deciding', () => {
  const states = ['absent', 'ours', 'customised', 'foreign', 'unreadable'] as const;

  test('setup adds krnl-os only where it is missing, and drops the old entry only when it is ours and krnl-os runs the kit', () => {
    for (const atlas of states) {
      for (const krnl of states) {
        const { add, remove } = decide('setup', atlas, krnl);
        expect(add, `${atlas}/${krnl}`).toBe(krnl === 'absent');
        expect(remove, `${atlas}/${krnl}`).toBe(
          atlas === 'ours' && (krnl === 'absent' || krnl === 'ours' || krnl === 'customised'),
        );
      }
    }
  });

  test('migrate does nothing at all unless our own old atlas entry is there', () => {
    for (const atlas of states.filter((s) => s !== 'ours'))
      for (const krnl of states)
        expect(decide('migrate', atlas, krnl), `${atlas}/${krnl}`).toEqual({ add: false, remove: false });
    expect(decide('migrate', 'ours', 'absent')).toEqual({ add: true, remove: true });
    expect(decide('migrate', 'ours', 'ours')).toEqual({ add: false, remove: true });
    expect(decide('migrate', 'ours', 'foreign')).toEqual({ add: false, remove: false });
  });
});

describe('moving a device over (migrate, as the runner does after an update)', () => {
  test('our own atlas entry becomes krnl-os in both CLIs, with exactly these commands', async () => {
    const m = machine({ claude: {}, codex: {} });
    for (const c of ['claude', 'codex'] as const)
      fs.writeFileSync(path.join(m.dir, `${c}.state.json`), JSON.stringify({ atlas: ours(m) }));
    const results = await register({ dir: m.kit, mode: 'migrate', ...viaStubs(m) });
    expect(m.servers('claude')).toEqual({
      'krnl-os': { scope: 'User config (available in all your projects)', command: 'node', args: [m.mcp], env: {} },
    });
    expect(m.servers('codex')['krnl-os']).toMatchObject({ command: 'node', args: [m.mcp] });
    expect(m.servers('codex')).not.toHaveProperty('atlas');
    expect(results.find((r: { cli: string }) => r.cli === 'claude').commands).toEqual([
      ['claude', 'mcp', 'get', 'atlas'],
      ['claude', 'mcp', 'get', 'krnl-os'],
      ['claude', 'mcp', 'add', '--scope', 'user', 'krnl-os', '--', 'node', m.mcp],
      ['claude', 'mcp', 'get', 'krnl-os'],
      ['claude', 'mcp', 'remove', '--scope', 'user', 'atlas'],
    ]);
    expect(results.find((r: { cli: string }) => r.cli === 'codex').commands).toEqual([
      ['codex', 'mcp', 'get', 'atlas', '--json'],
      ['codex', 'mcp', 'get', 'krnl-os', '--json'],
      ['codex', 'mcp', 'add', 'krnl-os', '--', 'node', m.mcp],
      ['codex', 'mcp', 'get', 'krnl-os', '--json'],
      ['codex', 'mcp', 'remove', 'atlas'],
    ]);
  });

  test('a device that has already moved over is only looked at, so running it again changes nothing', async () => {
    const m = machine({ claude: {}, codex: {} });
    fs.writeFileSync(path.join(m.dir, 'claude.state.json'), JSON.stringify({ atlas: ours(m) }));
    await register({ dir: m.kit, mode: 'migrate', ...viaStubs(m) });
    const after = fs.readFileSync(path.join(m.dir, 'claude.state.json'), 'utf8');
    const again = await register({ dir: m.kit, mode: 'migrate', ...viaStubs(m) });
    expect(fs.readFileSync(path.join(m.dir, 'claude.state.json'), 'utf8')).toBe(after);
    expect(again.find((r: { cli: string }) => r.cli === 'claude').commands).toEqual([
      ['claude', 'mcp', 'get', 'atlas'],
    ]);
    expect(again.flatMap((r: { lines: string[] }) => r.lines)).toEqual([]); // quiet when there is nothing to do
  });

  test('krnl-os already there and ours: the leftover atlas entry is dropped without adding anything', async () => {
    const m = machine({ claude: {} });
    fs.writeFileSync(path.join(m.dir, 'claude.state.json'), JSON.stringify({ 'atlas': ours(m), 'krnl-os': ours(m) }));
    const [claude] = await register({ dir: m.kit, mode: 'migrate', ...viaStubs(m) });
    expect(claude.commands.map((c: string[]) => c.slice(1, 3).join(' '))).toEqual(['mcp get', 'mcp get', 'mcp remove']);
    expect(Object.keys(m.servers('claude'))).toEqual(['krnl-os']);
  });

  test('someone else’s server called atlas is never touched, whatever the mode', async () => {
    for (const mode of ['migrate', 'setup']) {
      const m = machine({ claude: {}, codex: {} });
      const theirs = { command: 'node', args: ['/home/someone/atlas-maps/server.js'], env: {} };
      for (const c of ['claude', 'codex'])
        fs.writeFileSync(path.join(m.dir, `${c}.state.json`), JSON.stringify({ atlas: theirs }));
      const results = await register({ dir: m.kit, mode, ...viaStubs(m) });
      for (const c of ['claude', 'codex']) expect(m.servers(c).atlas, `${mode} ${c}`).toEqual(theirs);
      for (const r of results)
        expect(
          r.commands.filter((x: string[]) => x[2] === 'remove'),
          mode,
        ).toEqual([]);
    }
  });

  test('the atlas entry of a kit run from somewhere else (a checkout) is not ours either', async () => {
    const m = machine({ claude: {} });
    const checkout = { command: 'node', args: ['/home/dev/Coding/krnl-os/hub/public/agent/atlas-mcp.mjs'], env: {} };
    fs.writeFileSync(path.join(m.dir, 'claude.state.json'), JSON.stringify({ atlas: checkout }));
    await register({ dir: m.kit, mode: 'migrate', ...viaStubs(m) });
    expect(m.servers('claude')).toEqual({ atlas: checkout });
  });

  test('our atlas entry with settings of its own is left exactly as it is', async () => {
    const m = machine({ claude: {} });
    const custom = ours(m, { env: { ATLAS_AGENT: 'claude-code@mine' } });
    fs.writeFileSync(path.join(m.dir, 'claude.state.json'), JSON.stringify({ atlas: custom }));
    const [claude] = await register({ dir: m.kit, mode: 'migrate', ...viaStubs(m) });
    expect(m.servers('claude')).toEqual({ atlas: custom });
    expect(claude.lines.join('\n')).toMatch(/settings of its own; left as it is/);
  });

  test('krnl-os that is not ours blocks the move: nothing is overwritten and the old entry stays', async () => {
    const m = machine({ claude: {} });
    const theirs = { command: 'npx', args: ['their-krnl-os'], env: {} };
    fs.writeFileSync(path.join(m.dir, 'claude.state.json'), JSON.stringify({ 'atlas': ours(m), 'krnl-os': theirs }));
    await register({ dir: m.kit, mode: 'migrate', ...viaStubs(m) });
    expect(m.servers('claude')).toEqual({ 'atlas': ours(m), 'krnl-os': theirs });
  });

  test('if krnl-os cannot be added, the old entry stays', async () => {
    const m = machine({ claude: {} });
    fs.writeFileSync(path.join(m.dir, 'claude.state.json'), JSON.stringify({ atlas: ours(m) }));
    const [claude] = await register({ dir: m.kit, mode: 'migrate', ...viaStubs(m, { STUB_FAIL_ADD: '1' }) });
    expect(m.servers('claude')).toEqual({ atlas: ours(m) });
    expect(claude.lines.join('\n')).toMatch(/could not add "krnl-os"/);
  });

  test('a CLI that is not installed is skipped, quietly and without error', async () => {
    const m = machine({ claude: {} }); // no codex
    fs.writeFileSync(path.join(m.dir, 'claude.state.json'), JSON.stringify({ atlas: ours(m) }));
    const results = await register({ dir: m.kit, mode: 'migrate', ...viaStubs(m) });
    const codex = results.find((r: { cli: string }) => r.cli === 'codex');
    expect(codex.commands).toEqual([]);
    expect(codex.skipped).toBe(true);
    expect(codex.lines).toEqual(['Codex is not installed, or not on PATH; skipped']);
    expect(Object.keys(m.servers('claude'))).toEqual(['krnl-os']);
  });

  test('a CLI that cannot be read leaves everything alone', async () => {
    const m = machine({ claude: {} });
    fs.writeFileSync(path.join(m.dir, 'claude.state.json'), JSON.stringify({ atlas: ours(m) }));
    const [claude] = await register({
      dir: m.kit,
      mode: 'migrate',
      find: viaStubs(m).find,
      run: async () => ({ code: 1, stdout: '', stderr: 'Segmentation fault' }),
    });
    expect(m.servers('claude')).toEqual({ atlas: ours(m) });
    expect(claude.commands.every((c: string[]) => c[2] === 'get')).toBe(true);
  });

  test('a Codex from before --json is read from its text', async () => {
    const m = machine({ codex: {} });
    fs.writeFileSync(path.join(m.dir, 'codex.state.json'), JSON.stringify({ atlas: ours(m) }));
    const [, codex] = await register({ dir: m.kit, mode: 'migrate', ...viaStubs(m, { STUB_OLD_CODEX: '1' }) });
    expect(Object.keys(m.servers('codex'))).toEqual(['krnl-os']);
    expect(codex.commands[0]).toEqual(['codex', 'mcp', 'get', 'atlas', '--json']);
    expect(codex.commands[1]).toEqual(['codex', 'mcp', 'get', 'atlas']);
  });
});

describe('connecting a device (setup)', () => {
  test('a device with nothing registered gets krnl-os, and no atlas', async () => {
    const m = machine({ claude: {}, codex: {} });
    const results = await register({ dir: m.kit, mode: 'setup', ...viaStubs(m) });
    for (const c of ['claude', 'codex']) expect(Object.keys(m.servers(c))).toEqual(['krnl-os']);
    expect(results.flatMap((r: { lines: string[] }) => r.lines)).toEqual([
      '✓ KRNL OS tools added to Claude Code',
      '✓ KRNL OS tools added to Codex',
    ]);
  });

  test('setting up again adds nothing a second time', async () => {
    const m = machine({ claude: {} });
    await register({ dir: m.kit, mode: 'setup', ...viaStubs(m) });
    const [again] = await register({ dir: m.kit, mode: 'setup', ...viaStubs(m) });
    expect(again.commands.some((c: string[]) => c[2] === 'add' || c[2] === 'remove')).toBe(false);
    expect(again.lines).toEqual(['✓ KRNL OS tools already in Claude Code']);
  });

  test('a krnl-os that is not ours is neither replaced nor removed', async () => {
    const m = machine({ claude: {} });
    const theirs = { command: 'npx', args: ['their-krnl-os'], env: {} };
    fs.writeFileSync(path.join(m.dir, 'claude.state.json'), JSON.stringify({ 'krnl-os': theirs }));
    const [claude] = await register({ dir: m.kit, mode: 'setup', ...viaStubs(m) });
    expect(m.servers('claude')).toEqual({ 'krnl-os': theirs });
    expect(claude.commands.some((c: string[]) => c[2] === 'add' || c[2] === 'remove')).toBe(false);
  });

  test('someone else’s atlas stays beside the new krnl-os', async () => {
    const m = machine({ codex: {} });
    const theirs = { command: 'node', args: ['/srv/atlas-maps.js'], env: {} };
    fs.writeFileSync(path.join(m.dir, 'codex.state.json'), JSON.stringify({ atlas: theirs }));
    await register({ dir: m.kit, mode: 'setup', ...viaStubs(m) });
    expect(Object.keys(m.servers('codex')).sort()).toEqual(['atlas', 'krnl-os']);
    expect(m.servers('codex').atlas).toEqual(theirs);
  });
});

describe('as a program, with no shell', () => {
  test('run by node from a folder whose name is full of shell syntax, it passes that path through untouched', () => {
    const m = machine({ claude: {} }, 'dot atlas $(touch pwned); `touch pwned2`');
    fs.writeFileSync(
      path.join(m.dir, 'claude.state.json'),
      JSON.stringify({ atlas: { command: 'node', args: [m.mcp], env: {} } }),
    );
    const r = spawnSync(process.execPath, [path.join(m.kit, 'atlas-mcp-register.mjs'), 'migrate'], {
      encoding: 'utf8',
      cwd: m.dir,
      env: { ...m.env, STUB_STATE: path.join(m.dir, 'claude.state.json'), STUB_LOG: path.join(m.dir, 'claude.log') },
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('now has the tools as "krnl-os", not "atlas"');
    expect(m.log('claude').find((c) => c[2] === 'add')).toEqual([
      'claude',
      'mcp',
      'add',
      '--scope',
      'user',
      'krnl-os',
      '--',
      'node',
      m.mcp,
    ]);
    expect(fs.existsSync(path.join(m.dir, 'pwned'))).toBe(false);
    expect(fs.existsSync(path.join(m.dir, 'pwned2'))).toBe(false);
    expect(fs.existsSync(path.join(m.kit, 'pwned'))).toBe(false);
  });

  test('it finds a CLI on PATH, and reports none when there is none', () => {
    const m = machine({ claude: {} });
    expect(findCli('claude', { PATH: m.bin })?.file).toBe(path.join(m.bin, 'claude'));
    expect(findCli('codex', { PATH: m.bin })).toBeNull();
  });

  test('with neither CLI installed it says so and exits 0', () => {
    const m = machine({});
    const r = spawnSync(process.execPath, [path.join(m.kit, 'atlas-mcp-register.mjs')], {
      encoding: 'utf8',
      env: { HOME: m.dir, PATH: '/nonexistent' },
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('Claude Code is not installed, or not on PATH; skipped');
    expect(r.stdout).toContain('Codex is not installed, or not on PATH; skipped');
  });
});
