import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { brotliDecompressSync } from 'node:zlib';
import { expect, onTestFinished, test } from 'vitest';
// @ts-expect-error a plain script: the server's image runs it with node alone
import { compressBuild } from '../scripts/compress.mjs';

test('each text file gets a smaller copy beside it, and stays as it was', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'krnl-compress-'));
  onTestFinished(() => fs.rmSync(folder, { recursive: true }));
  const words = 'the same words again '.repeat(50);
  const files = {
    'index.html': words,
    'assets/app.js': words,
    'assets/tiny.css': 'a{}',
    'icon.png': words,
    'agent/kit.json': words,
  };
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
    fs.writeFileSync(path.join(folder, name), text);
  }
  const done: { name: string }[] = await compressBuild(folder);
  expect(done.map(({ name }) => name).sort()).toEqual([path.join('assets', 'app.js'), 'index.html']);
  for (const [name, text] of Object.entries(files)) expect(fs.readFileSync(path.join(folder, name), 'utf8')).toBe(text);
  for (const { name } of done)
    expect(brotliDecompressSync(fs.readFileSync(path.join(folder, `${name}.br`))).toString()).toBe(words);
  // Not smaller, already small, or signed as it is.
  for (const name of ['assets/tiny.css', 'icon.png', 'agent/kit.json'])
    expect(fs.existsSync(path.join(folder, `${name}.br`)), name).toBe(false);
});
