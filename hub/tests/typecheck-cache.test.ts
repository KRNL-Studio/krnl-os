import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// The typecheck keeps what it worked out in node_modules/.tmp, so a second run reads only what changed. A run
// that trusted old work would let a type error through, so each project's own settings are tried on two files.
const hub = fileURLToPath(new URL('../', import.meta.url));

describe.each(['tsconfig.app.json', 'tsconfig.node.json'])('the typecheck cache of %s', (config) => {
  let dir: string;
  const write = (name: string, text: string) => writeFileSync(join(dir, name), text);
  const check = () => {
    const r = spawnSync(join(hub, 'node_modules/.bin/tsc'), ['-b', dir], { encoding: 'utf8' });
    return { ok: r.status === 0, out: r.stdout + r.stderr };
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'krnl-types-'));
    write(
      'tsconfig.json',
      JSON.stringify({
        extends: join(hub, config),
        compilerOptions: { tsBuildInfoFile: './cache.tsbuildinfo', types: [], paths: {} },
        include: ['*.ts'],
      }),
    );
    write('size.ts', 'export const size: number = 1;\n');
    write('label.ts', "import { size } from './size';\nexport const label: number = size;\n");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('keeps its work between runs', () => {
    expect(check()).toEqual({ ok: true, out: '' });
    // Without "incremental" the file is still written, but names the files and nothing about them.
    expect(JSON.parse(readFileSync(join(dir, 'cache.tsbuildinfo'), 'utf8'))).toHaveProperty('fileInfos');
    expect(check()).toEqual({ ok: true, out: '' });
  });

  it('finds an error a change makes in another file, every time, until it is mended', () => {
    expect(check().ok).toBe(true);
    write('size.ts', "export const size: string = 'one';\n");
    for (let run = 0; run < 2; run++) {
      const { ok, out } = check();
      expect(ok).toBe(false);
      expect(out).toMatch(/label\.ts.*TS2322/);
    }
    write('size.ts', 'export const size: number = 2;\n');
    expect(check()).toEqual({ ok: true, out: '' });
  });

  it('finds the error a removed file leaves behind', () => {
    expect(check().ok).toBe(true);
    rmSync(join(dir, 'size.ts'));
    const { ok, out } = check();
    expect(ok).toBe(false);
    expect(out).toMatch(/label\.ts.*TS2307/);
  });
});
