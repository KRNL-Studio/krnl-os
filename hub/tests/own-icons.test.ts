import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { expect, test } from 'vitest';
import { iconFiles, ownIcons } from '../scripts/ownIcons';

const folder = path.join(path.dirname(createRequire(import.meta.url).resolve('lucide-react/package.json')), 'dist/esm');
const files = iconFiles(fs.readFileSync(path.join(folder, 'lucide-react.mjs'), 'utf8'));
const own = (code: string) => ownIcons(code, files, '/icons');

test('an icon is asked for by its own file, under the name the page gave it', () => {
  expect(own('import { Plus, X as X$1, CheckIcon } from "lucide-react";')).toBe(
    'import Plus from "/icons/icons/plus.mjs"; import X$1 from "/icons/icons/x.mjs"; import CheckIcon from "/icons/icons/check.mjs";',
  );
  expect(own("import {\n  Plus,\n} from 'lucide-react';\nplus();")).toBe(
    'import Plus from "/icons/icons/plus.mjs";\nplus();',
  );
});

test('what is no icon stays with the package, and other imports are left alone', () => {
  expect(own('import { Plus, useLucideContext } from "lucide-react";')).toBe(
    'import Plus from "/icons/icons/plus.mjs"; import { useLucideContext } from \'lucide-react\';',
  );
  const other = 'import { Plus } from "./glyphs"; import * as all from "lucide-react";';
  expect(own(other)).toBe(other);
});

test('every icon the package names has its file', () => {
  expect(files.size).toBeGreaterThan(1000);
  for (const file of new Set(files.values())) expect(fs.existsSync(path.join(folder, file)), file).toBe(true);
});

test('the app takes its icons by name, so a build can send each to its own file', () => {
  const all = fs.globSync('{src,desktop,shared}/**/*.{ts,tsx}', { cwd: path.join(import.meta.dirname, '..') });
  const left = all.flatMap((file) => {
    const code = fs
      .readFileSync(path.join(import.meta.dirname, '..', file), 'utf8')
      .replace(/import type [^;]*;|\btype \w+,?/g, '');
    return /import [^;]*from ['"]lucide-react['"]/.test(own(code).replace(/import\s*\{\s*\}[^;]*;/g, '')) ? [file] : [];
  });
  expect(left).toEqual([]);
});
