import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const runner = fileURLToPath(new URL('../public/agent/atlas-runner.mjs', import.meta.url));

test('refuses a config named claims.json without removing it', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-runner-claims-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, 'claims.json');
  const original = JSON.stringify({
    url: 'http://127.0.0.1:1',
    key: 'test-fixture-only-value',
    device: 'test',
    agents: { test: { cmd: [process.execPath] } },
  });
  writeFileSync(config, original, { mode: 0o600 });

  const child = spawnSync(process.execPath, [runner, '--config', config, '--check'], { encoding: 'utf8', timeout: 10_000 });
  assert.ifError(child.error);
  assert.ok(existsSync(config), 'startup must leave the config in place');
  assert.equal(readFileSync(config, 'utf8'), original);
  assert.equal(child.status, 1);
  assert.match(child.stderr, /the config file cannot be named claims\.json/);
});
