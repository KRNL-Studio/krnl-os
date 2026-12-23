import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { main, type CliIO } from '../src/cli.js';
import { Vault } from '../src/runtime/vault.js';
import { startMockKrnl, type MockKrnl } from './helpers/mock-krnl.js';
import { keyProvider, MASTER_HEX, tempDir } from './helpers/setup.js';

let tmp: ReturnType<typeof tempDir>;
beforeEach(() => {
  tmp = tempDir();
});
afterEach(() => tmp.cleanup());

function io(stdin: string | Readable = '') {
  const out: string[] = [];
  const err: string[] = [];
  const value: CliIO = {
    stdin: typeof stdin === 'string' ? Readable.from([Buffer.from(stdin)]) : stdin,
    stdout: { write: (s: string) => out.push(s) },
    stderr: { write: (s: string) => err.push(s) },
    env: { KRNL_CONNECTORS_KEY_HEX: MASTER_HEX, KRNL_CONNECTORS_DATA_DIR: tmp.dir, KRNL_WORKSPACE_ID: 'ws_cli' },
  };
  return { io: value, out, err, text: () => out.join(''), errors: () => err.join('') };
}

const vault = () => Vault.open({ dataDir: tmp.dir, workspaceId: 'ws_cli', keyProvider: keyProvider() });

describe('secret set', () => {
  it('stores a value read from stdin', async () => {
    const t = io('ghp_from_stdin_value_123\n');
    expect(await main(['secret', 'set', 'github', 'pat'], t.io)).toBe(0);
    expect(await (await vault()).get('github', 'pat')).toBe('ghp_from_stdin_value_123');
    expect(t.text()).not.toContain('ghp_from_stdin_value_123');
  });

  it('refuses a value given on the command line, without echoing it', async () => {
    const t = io('');
    expect(await main(['secret', 'set', 'github', 'pat', 'ghp_on_argv_never_ok'], t.io)).toBe(2);
    expect(t.errors()).toContain('read from stdin, never from the command line');
    expect(t.errors()).not.toContain('ghp_on_argv_never_ok');
    for (const argv of [
      ['secret', 'set', 'github', 'pat', '--value', 'ghp_flag_value_xx'],
      ['secret', 'set', 'github', 'pat', '--value=ghp_flag_value_xx'],
    ]) {
      const u = io('');
      expect(await main(argv, u.io)).toBe(2);
      expect(u.errors()).not.toContain('ghp_flag_value_xx');
    }
    expect((await vault()).has('github', 'pat')).toBe(false);
  });

  it('refuses undeclared names, unknown connectors, empty and multi-line values', async () => {
    const cases: Array<[string[], string, string]> = [
      [['secret', 'set', 'github', 'token'], 'x-value-123', 'That connector has no secret by that name (it has: pat)'],
      [['secret', 'set', 'nope', 'pat'], 'x-value-123', 'Unknown connector'],
      [['secret', 'set', 'github', 'pat'], '', 'No value was given'],
      [['secret', 'set', 'github', 'pat'], '\n', 'No value was given'],
      [['secret', 'set', 'github', 'pat'], 'line-one\nline-two\n', 'single line'],
      [['secret', 'set', 'burn-alerts', 'anything'], 'x-value-123', 'has no secret by that name (it uses none)'],
      [['secret', 'get', 'github', 'pat'], '', 'Usage: secret set'],
    ];
    for (const [argv, stdin, message] of cases) {
      const t = io(stdin);
      expect(await main(argv, t.io), argv.join(' ')).toBe(2);
      expect(t.errors()).toContain(message);
    }
    expect((await vault()).refs()).toEqual([]);
  });

  it('knows webhook endpoint secrets from the linked config', async () => {
    const cfgFile = join(tmp.dir, 'extra.json');
    writeFileSync(cfgFile, JSON.stringify({ connectors: { webhooks: { config: { endpoints: [{ id: 'vercel-main', preset: 'vercel-spend', usdToInrRate: 85 }] } } } }));
    expect(await main(['link', '--url', 'https://os.krnl.test', '--config', cfgFile], io('wk_linked_workspace_key_1').io)).toBe(0);
    expect(await main(['secret', 'set', 'webhooks', 'vercel-main'], io('whsec_vercel_from_cli_1').io)).toBe(0);
    expect(await (await vault()).get('webhooks', 'vercel-main')).toBe('whsec_vercel_from_cli_1');
  });

  it('reads hidden input from a terminal', async () => {
    const tty = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode(m: boolean): void; raw: boolean[] };
    tty.isTTY = true;
    tty.raw = [];
    tty.setRawMode = (m) => void tty.raw.push(m);
    const t = io(tty);
    const done = main(['secret', 'set', 'github', 'pat'], t.io);
    setTimeout(() => tty.write('ghp_typedX\u007f_value_ok\r'), 5);
    expect(await done).toBe(0);
    expect(tty.raw).toEqual([true, false]);
    expect(await (await vault()).get('github', 'pat')).toBe('ghp_typed_value_ok');
    expect(t.errors()).toBe('github/pat: \n');
  });
});

describe('link, status and sync', () => {
  let krnl: MockKrnl;
  beforeEach(async () => {
    krnl = await startMockKrnl();
  });
  afterEach(() => krnl.close());

  it('links with the key from stdin, reports status without values, and syncs once', async () => {
    expect(await main(['link', '--url', krnl.url, '--owner', 'rohan'], io(`${krnl.workspaceKey}\n`).io)).toBe(0);
    const cfgPath = join(tmp.dir, 'connectors', 'ws_cli', 'config.json');
    expect(statSync(cfgPath).mode & 0o777).toBe(0o600);
    expect(readFileSync(cfgPath, 'utf8')).not.toContain(krnl.workspaceKey);
    expect(JSON.parse(readFileSync(cfgPath, 'utf8'))).toMatchObject({ workspaceId: 'ws_cli', krnlUrl: krnl.url, owner: 'rohan' });

    const s = io();
    expect(await main(['status'], s.io)).toBe(0);
    const status = JSON.parse(s.text());
    expect(status.connectors.map((c: { id: string }) => c.id)).toEqual(['burn-alerts']);
    expect(s.text()).not.toContain(krnl.workspaceKey);

    const y = io();
    expect(await main(['sync', '--once'], y.io)).toBe(0);
    expect(y.errors()).toContain('"msg":"Run finished"');
    expect(JSON.parse(y.text())).toEqual([{ connector: 'burn-alerts', stream: 'daily', ok: true, consecutiveFailures: 0 }]);
    expect(krnl.checkins.at(-1)).toBe('Connectors: 1 connector healthy');
    expect(krnl.bodies.join()).not.toContain(krnl.workspaceKey);

    const e = io();
    expect(await main(['events', 'replay'], e.io)).toBe(0);
    expect(e.text()).toBe('Replayed 0 failed events; 0 still failed, 0 pending\n');
    expect(JSON.parse(s.text()).events).toEqual({ pending: 0, failed: 0, processed: 0, pendingNudges: [], failedEvents: [] });
  });

  it('refuses a link without a URL, a key on argv, and plain HTTP to a remote host', async () => {
    expect(await main(['link'], io('wk_key_value_000001').io)).toBe(2);
    expect(await main(['link', 'wk_key_on_argv_00001', '--url', 'https://os.krnl.test'], io('').io)).toBe(2);
    const t = io('wk_key_value_000001');
    expect(await main(['link', '--url', 'http://os.krnl.test'], t.io)).toBe(1);
    expect(t.errors()).toContain('must be https');
    expect((await vault()).refs()).toEqual([]);
  });

  it('needs --once to sync, and a workspace', async () => {
    expect(await main(['sync'], io().io)).toBe(2);
    const t = io();
    delete t.io.env.KRNL_WORKSPACE_ID;
    expect(await main(['status'], t.io)).toBe(2);
    expect(t.errors()).toContain('Which workspace');
  });
});
