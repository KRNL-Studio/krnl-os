import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { isPlain, sortTests } from '../scripts/plain-tests';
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
    ['a helper that may do any of these', "import { core } from './core';"],
  ])('gives a file with %s its own', (_, line) => {
    expect(isPlain('tests/a.test.ts', imports + line)).toBe(false);
  });

  it('gives a file with components its own', () => {
    expect(isPlain('src/a.test.tsx', imports)).toBe(false);
  });

  it('shares a process between the plain files only', () => {
    const { plain, own } = sortTests(hub);
    expect(plain.length).toBeGreaterThan(50);
    expect(own).toContain('tests/plain-tests.test.ts');
    const projects = config.test!.projects as {
      test: { name: string; include: string[]; exclude?: string[]; isolate?: boolean };
    }[];
    expect(projects.filter((p) => p.test.isolate === false).map((p) => p.test)).toEqual([
      { name: 'plain', include: plain, isolate: false },
    ]);
    expect(projects.find((p) => p.test.name === 'app')!.test.exclude).toEqual(expect.arrayContaining(plain));
  });
});
