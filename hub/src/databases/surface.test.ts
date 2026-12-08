import { readFileSync, readdirSync } from 'node:fs';
import { expect, test } from 'vitest';

const dir = new URL('./', import.meta.url);
const read = (name: string) => readFileSync(new URL(name, dir), 'utf8');
const sources = [
  ...readdirSync(dir)
    .filter((f) => f.endsWith('.tsx'))
    .map((f) => [f, read(f)] as const),
  ['../docs/databaseBlock.tsx', read('../docs/databaseBlock.tsx')] as const,
];

test('the database stylesheets stay under the 900 lines the spec allows', () => {
  const lines = readdirSync(dir)
    .filter((f) => f.endsWith('.css'))
    .reduce((sum, f) => sum + read(f).split('\n').length, 0);
  expect(lines).toBeLessThan(900);
});

test('the active cell lays its translucent fill on the panel, so the canvas text under it does not show twice', () => {
  const rule = /\.db-selected\s*\{([^}]*)\}/.exec(read('databases.css'))?.[1] ?? '';
  expect(rule).toMatch(/background:[^;]*var\(--fill-selected\)[^;]*var\(--background\)/);
});

test('no database screen says Loading or Opening while it waits: the header and a skeleton show instead', () => {
  for (const [name, source] of sources) {
    expect(source, name).not.toMatch(/(["'>]|title=["'])\s*(Loading|Opening)[^"'<]*…/);
  }
});

test('row actions name themselves with a Hint, not a title attribute', () => {
  for (const [name, source] of sources) {
    expect(source, name).not.toMatch(/aria-label="Row actions"\s+title=/);
    expect(source, name).not.toMatch(/<DropdownMenuTrigger[^>]*\stitle=/);
  }
});
