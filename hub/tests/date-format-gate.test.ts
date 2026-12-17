// A displayed date must read the same way on every machine. Keep local formatting in lib/dates.ts.
import { readdirSync, readFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

const src = fileURLToPath(new URL('../src/', import.meta.url));

// Only these cells can opt into the database's own relative date format.
const cellFormats = new Set([
  'databases/gridLabels.ts', // Canvas cells use the property's relative setting.
  'databases/presentation.ts', // The record editor honours the same setting and its date tokens.
]);

test('only lib/dates formats dates and times for the UI', () => {
  const found: string[] = [];
  for (const path of readdirSync(src, { recursive: true })) {
    const file = path.split(sep).join('/');
    if (!/\.[cm]?[jt]sx?$/.test(file) || file === 'lib/dates.ts') continue;
    const source = readFileSync(join(src, path), 'utf8');
    const calls =
      /\bnew\s+Intl\s*\.\s*DateTimeFormat\b|\b(?:toLocale(?:Date|Time)String|formatDistance(?:ToNow)?(?:Strict)?)\s*(?:\?\.\s*)?\(/g;
    for (const match of source.matchAll(calls)) {
      if (cellFormats.has(file) && match[0].startsWith('formatDistanceToNow(')) continue;
      found.push(`${file}:${source.slice(0, match.index).split('\n').length} ${match[0]}`);
    }
  }
  expect(found).toEqual([]);
});
