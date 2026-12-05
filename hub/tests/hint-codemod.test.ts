// The codemod that turns title= on interactive elements into a Hint (scripts/hint-codemod.mjs, spec 3.12), on the
// fixtures in tests/fixtures/hint-codemod: each *.in.tsx becomes its *.out.tsx, a second run changes nothing, the
// result parses, and atlas/no-interactive-title finds only what the codemod said it left alone.
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Linter } from 'eslint';
import tseslint from 'typescript-eslint';
import ts from 'typescript';
import { afterEach, describe, expect, test } from 'vitest';
import atlas from '../eslint/atlas.js';
// @ts-expect-error: a plain .mjs script with no types
import { transform } from '../scripts/hint-codemod.mjs';

type Result = {
  code: string;
  changes: { line: number; label: string; note?: string }[];
  skipped: { line: number; why: string }[];
};
const run = transform as (text: string, file?: string, options?: { iconButtons?: boolean; safe?: string[] }) => Result;

const DIR = join(__dirname, 'fixtures', 'hint-codemod');
const SCRIPT = join(__dirname, '..', 'scripts', 'hint-codemod.mjs');
const read = (name: string) => readFileSync(join(DIR, name), 'utf8');

const CASES = [
  { name: 'basic', options: {} },
  { name: 'icons', options: { iconButtons: true } },
  { name: 'taken', options: {} },
];

const linter = new Linter();
const lintConfig = [
  {
    files: ['**/*.tsx'],
    languageOptions: { parser: tseslint.parser, parserOptions: { ecmaFeatures: { jsx: true } } },
    plugins: { atlas },
    rules: { 'atlas/no-interactive-title': 'error' as const },
  },
];
const titleReports = (code: string) =>
  linter.verify(code, lintConfig, 'fixture.tsx').filter((m) => m.ruleId === 'atlas/no-interactive-title');

function parses(code: string) {
  const sf = ts.createSourceFile('out.tsx', code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  return (sf as unknown as { parseDiagnostics: unknown[] }).parseDiagnostics.length === 0;
}

describe.each(CASES)('fixture $name', ({ name, options }) => {
  const input = read(`${name}.in.tsx`);
  const expected = read(`${name}.out.tsx`);
  const result = run(input, `${name}.tsx`, options);

  test('becomes its .out file', () => {
    expect(result.code).toBe(expected);
  });

  test('a second run changes nothing', () => {
    const again = run(expected, `${name}.tsx`, options);
    expect(again.code).toBe(expected);
    expect(again.changes).toEqual([]);
  });

  test('the result parses', () => {
    expect(parses(result.code)).toBe(true);
  });

  test('the lint rule finds only what was left alone', () => {
    const before = titleReports(input).length;
    const after = titleReports(result.code).length;
    const titledChanges = options.iconButtons ? 0 : result.changes.length;
    expect(after).toBe(before - titledChanges);
    expect(after).toBe(result.skipped.length);
  });
});

describe('what it does to one element', () => {
  test('a string title on an icon button becomes the label and the name', () => {
    const { code } = run(`const a = <Button size="icon-sm" title="Copy" onClick={copy}><Copy /></Button>;`);
    expect(code).toContain(
      `<Hint label="Copy"><Button size="icon-sm" aria-label="Copy" onClick={copy}><Copy /></Button></Hint>`,
    );
    expect(code).toMatch(/^import \{ Hint \} from '@\/components\/Hint';/);
  });

  test('a control with text keeps its text as its name', () => {
    const { code } = run(`const a = <Button title="Publish the draft" onClick={go}>Publish</Button>;`);
    expect(code).toContain(`<Hint label="Publish the draft"><Button onClick={go}>Publish</Button></Hint>`);
  });

  test('an existing aria-label is kept, not doubled', () => {
    const { code } = run(`const a = <button aria-label="Close panel" title="Close" onClick={x} />;`);
    expect(code).toContain(`<Hint label="Close"><button aria-label="Close panel" onClick={x} /></Hint>`);
  });

  test('a button kept in a constant that a trigger renders is left alone, so the menu still opens', () => {
    const source = [
      `const more = <Button size="icon-sm" aria-label="More" />;`,
      `const menu = <DropdownMenuTrigger render={more} />;`,
    ].join('\n');
    const { code, skipped } = run(source, 'a.tsx', { iconButtons: true });
    expect(code).toBe(source);
    expect(skipped[0].why).toMatch(/trigger takes as its render/);
    // The same constant used only as a child is still wrapped.
    const plain = run(`const more = <Button size="icon-sm" aria-label="More" />;`, 'a.tsx', { iconButtons: true });
    expect(plain.code).toContain(`<Hint label="More"><Button size="icon-sm" aria-label="More" /></Hint>`);
  });

  test('a key moves to the Hint', () => {
    const { code } = run(`const a = xs.map((x) => <a key={x.id} title={x.name} href={x.href}>{x.name}</a>);`);
    expect(code).toContain(`<Hint key={x.id} label={x.name}><a href={x.href}>{x.name}</a></Hint>`);
  });

  test('a disabled native control is changed and flagged; a disabled Button is not flagged', () => {
    const raw = run(`const a = <button disabled={busy} title={why} onClick={go}>Go</button>;`);
    expect(raw.changes[0].note).toMatch(/disabled/);
    const button = run(`const a = <Button disabled={busy} title={why} onClick={go}>Go</Button>;`);
    expect(button.changes[0].note).toBeUndefined();
  });

  test('a title on something that does nothing stays', () => {
    const src = `const a = <span title={full}>{short}</span>;`;
    expect(run(src).code).toBe(src);
  });

  test('an unknown component is left alone unless named safe', () => {
    const src = `const a = <Chip title="Remove" onClick={drop} />;`;
    const left = run(src);
    expect(left.code).toBe(src);
    expect(left.skipped[0].why).toContain('--safe=Chip');
    expect(run(src, 'x.tsx', { safe: ['Chip'] }).code).toContain(
      '<Hint label="Remove"><Chip aria-label="Remove" onClick={drop} /></Hint>',
    );
  });

  test('a title inside a prop that is not a trigger render is left alone', () => {
    const src = `const a = <Field action={<Button title="Clear" onClick={c} />} />;`;
    const r = run(src);
    expect(r.code).toBe(src);
    expect(r.skipped[0].why).toContain('inside a prop');
  });

  test('an element already in a Hint is left alone', () => {
    const src = `import { Hint } from '@/components/Hint';\nconst a = <Hint label="Go"><Button title="Go" onClick={go} /></Hint>;`;
    const r = run(src);
    expect(r.code).toBe(src);
    expect(r.skipped[0].why).toContain('already inside a tooltip');
  });

  test('an existing import of ours gains Hint once', () => {
    const { code } = run(
      `import { ShortcutKeys } from '@/components/Hint';\nconst a = <Button title="Go" onClick={go} />;`,
    );
    expect(code.startsWith(`import { Hint, ShortcutKeys } from '@/components/Hint';`)).toBe(true);
    expect(code.match(/import/g)).toHaveLength(1);
  });

  test('double quotes and no semicolons follow the file', () => {
    const { code } = run(`import { cn } from "@/lib/utils"\nconst a = <button title="Toggle" onClick={t} />`);
    expect(code).toContain(`import { Hint } from "@/components/Hint"\n`);
  });

  test('a title alone on its line leaves no blank line', () => {
    const { code } = run(
      `const a = (\n  <Button\n    size="sm"\n    title="Save"\n    onClick={save}\n  >\n    Save\n  </Button>\n);`,
    );
    expect(code).toContain(
      `  <Hint label="Save">\n    <Button\n      size="sm"\n      onClick={save}\n    >\n      Save\n    </Button>\n  </Hint>`,
    );
  });
});

describe('the command line', () => {
  let dir = '';
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  function copyBasic() {
    dir = mkdtempSync(join(tmpdir(), 'hint-codemod-'));
    const file = join(dir, 'basic.tsx');
    copyFileSync(join(DIR, 'basic.in.tsx'), file);
    return file;
  }
  const cli = (...args: string[]) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });

  test('a dry run writes nothing and says what it would do', () => {
    const file = copyBasic();
    const out = cli(file);
    expect(out.status).toBe(0);
    expect(out.stdout).toContain('Would change 7 elements in 1 file; left 2 alone. Nothing was written');
    expect(out.stdout).toContain('left alone: empty title');
    expect(readFileSync(file, 'utf8')).toBe(read('basic.in.tsx'));
  });

  test('--check fails while something is left to change, and --write fixes it', () => {
    const file = copyBasic();
    expect(cli('--check', file).status).toBe(1);
    expect(cli('--write', file).status).toBe(0);
    expect(readFileSync(file, 'utf8')).toBe(read('basic.out.tsx'));
    expect(cli('--check', file).status).toBe(0);
  });

  test('an unknown option stops before touching anything', () => {
    const file = copyBasic();
    const out = cli('--writ', file);
    expect(out.status).toBe(2);
    expect(readFileSync(file, 'utf8')).toBe(read('basic.in.tsx'));
  });
});
