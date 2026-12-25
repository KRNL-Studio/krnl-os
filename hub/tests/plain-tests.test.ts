import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { isPlain, needsCore, sortTests } from '../scripts/plain-tests';
import config from '../vitest.config';

const hub = fileURLToPath(new URL('../', import.meta.url));
const imports = "import { expect, it } from 'vitest';\nimport { days } from '../src/lib/dates';\n";

describe('which test files share a process', () => {
  it('lets plain checks share one', () => {
    expect(isPlain('tests/a.test.ts', `${imports}it('adds', () => expect(days(1)).toBe(1));`)).toBe(true);
    expect(isPlain('tests/a.test.ts', `${imports}import cases from './fixtures/cases.json';`)).toBe(true);
    expect(isPlain('tests/a.test.ts', `${imports}const at = process.cwd();`)).toBe(true);
  });

  it.each([
    // In two parts, or Vitest would take it as this file's own setting.
    ['a page', ['// @vitest', 'environment happy-dom'].join('-')],
    ['mocks', "vi.mock('../src/lib/dates');"],
    ['fake timers', 'vi.useFakeTimers();'],
    ['settings', "process.env.TZ = 'UTC';"],
    ['a changed folder', "process.chdir('/');"],
    ['a listener on the process', "process.on('exit', done);"],
    ['a program', "import { spawn } from 'node:child_process';"],
    ['a server', "import { createServer } from 'node:http';"],
    ['a changed global', 'globalThis.fetch = fake;'],
    ['a stand-in for the page', "Object.defineProperty(target, 'width', { value: 1 });"],
    ['a timer', 'setTimeout(done, 5);'],
    ['a helper that may do any of these', "import { sizes } from './sizes';"],
  ])('gives a file with %s its own', (_, line) => {
    expect(isPlain('tests/a.test.ts', imports + line)).toBe(false);
  });

  it('gives a file with components its own', () => {
    expect(isPlain('src/a.test.tsx', imports)).toBe(false);
  });

  it('shares a process between the plain files only', () => {
    const { plain, core, own } = sortTests(hub);
    expect(plain.length).toBeGreaterThan(50);
    expect(own).toContain('tests/plain-tests.test.ts');
    const projects = config.test!.projects as {
      test: { name: string; include: string[]; exclude?: string[]; isolate?: boolean };
    }[];
    expect(projects.filter((p) => p.test.isolate === false).map((p) => p.test)).toEqual([
      { name: 'plain', include: plain, isolate: false },
    ]);
    expect(projects.find((p) => p.test.name === 'app')!.test.exclude).toEqual(expect.arrayContaining([...plain, ...core]));
  });

  it('keeps the files that need the test core together', () => {
    // In parts, or this file would look like one of them.
    const from = (name: string) => ['.', name].join('/');
    expect(needsCore(`import { setup } from '${from('setup')}';`)).toBe(true);
    expect(needsCore(`const { core } = await import('${from('core')}');`)).toBe(true);
    expect(needsCore(`const server = await ${['start', 'Core'].join('')}(dir, key);`)).toBe(true);
    expect(needsCore(imports)).toBe(false);

    const { plain, core, own } = sortTests(hub);
    expect(core).toContain('tests/core-contract.test.ts');
    expect(own).toContain('tests/atlas-runner.test.ts');
    expect(new Set([...plain, ...core, ...own]).size).toBe(plain.length + core.length + own.length);
    const projects = config.test!.projects as { test: { name: string; include: string[] } }[];
    expect(projects.find((p) => p.test.name === 'core')!.test.include).toEqual(core);
  });
});
