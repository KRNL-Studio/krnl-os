// A fresh loopback core, as in krnl/tools/screens.mjs. The first stdout line
// carries the launch token. Keep it in the parent process, out of logs and bundles.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';

export const debugDir = path.resolve(import.meta.dirname, '../../krnl/target/debug');
export const binary = path.join(debugDir, process.platform === 'win32' ? 'krnl-serve.exe' : 'krnl-serve');

export async function startCore(dir: string, key: string, settings: NodeJS.ProcessEnv = {}, name = 'Verify Owner') {
  if (!existsSync(binary)) throw new Error('Missing krnl-serve. Run npm run build:test-core in hub/ first.');
  const child = spawn(binary, ['--db', path.join(dir, 'krnl.db'), '--name', name, '--email', 'verify@atlas.test'], {
    cwd: dir,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, ...settings, KRNL_DB_KEY_HEX: key },
  });
  // Drain diagnostics without forwarding credentials or request data to test reports.
  child.stderr.resume();
  const shutdown = () => {
    child.kill();
  };
  process.once('exit', shutdown);
  const closed = once(child, 'close').finally(() => process.off('exit', shutdown));
  const stop = async () => {
    shutdown();
    await closed;
  };
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      if (!line.startsWith('{')) continue;
      const { url, token } = JSON.parse(line) as { url: string; token: string };
      if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url) || !token) break;
      return { url, token, stop };
    }
    throw new Error('krnl-serve did not start a local core. Check the binary and database directory.');
  } catch (error) {
    await stop();
    throw error;
  }
}
