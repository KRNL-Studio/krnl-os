// The canvas page names each file it loads by its contents (KOB-151), so a browser never runs
// one deploy's scripts in another deploy's page.
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { CANVAS_ASSET, stampCanvas } from '../scripts/vite';

const source = path.resolve(import.meta.dirname, '../public/canvas');
let dir = '';
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const copy = () => {
  dir = mkdtempSync(path.join(tmpdir(), 'canvas-'));
  cpSync(source, dir, { recursive: true });
  return dir;
};
const loads = (html: string) => [...html.matchAll(/\s(?:src|href)="([^"]+)"/g)].map((m) => m[1]);

test('every script and stylesheet the canvas page loads is named by its contents', () => {
  const plain = loads(readFileSync(path.join(source, 'index.html'), 'utf8'));
  // Each one is a file beside the page: anything else would escape the stamping.
  expect(plain.length).toBeGreaterThan(5);
  for (const name of plain) expect(name, name).toMatch(/^[\w.-]+\.(js|css)$/);
  expect([...readFileSync(path.join(source, 'index.html'), 'utf8').matchAll(CANVAS_ASSET)].length).toBe(plain.length);

  stampCanvas(copy());
  const stamped = loads(readFileSync(path.join(dir, 'index.html'), 'utf8'));
  expect(stamped.length).toBe(plain.length);
  for (const url of stamped) {
    const [name, version] = url.split('?v=');
    const want = createHash('sha256')
      .update(readFileSync(path.join(source, name)))
      .digest('hex')
      .slice(0, 12);
    expect(version, name).toBe(want);
  }
});

test('changing a script changes its name, and only its name', () => {
  stampCanvas(copy());
  const before = loads(readFileSync(path.join(dir, 'index.html'), 'utf8'));
  rmSync(dir, { recursive: true, force: true });
  copy();
  writeFileSync(path.join(dir, 'app.js'), readFileSync(path.join(dir, 'app.js'), 'utf8') + '\n// changed\n');
  stampCanvas(dir);
  const after = loads(readFileSync(path.join(dir, 'index.html'), 'utf8'));
  const changed = after.filter((url, i) => url !== before[i]);
  expect(changed).toHaveLength(1);
  expect(changed[0]).toMatch(/^app\.js\?v=/);
});

test('a file the page names that is not there fails the build', () => {
  copy();
  rmSync(path.join(dir, 'selbar.js'));
  expect(() => stampCanvas(dir)).toThrow(/selbar\.js/);
});
