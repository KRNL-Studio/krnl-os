import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, test } from 'vitest';

/* Vite minifies CSS with lightningcss, which folds `translate: none` into `transform` and drops it. A rule
   that only cleared `translate` then kept Tailwind's `translate: var(--tw-translate-x) var(--tw-translate-y)`
   in a built app, though the dev server, which does not minify, showed it right: every dialog's phone
   sheet sat half off the screen. */
const require = createRequire(import.meta.url);
const { transform } = require('lightningcss') as typeof import('lightningcss');

// Vite's default build target ('baseline-widely-available').
const version = (major: number, minor = 0) => (major << 16) | (minor << 8);
const targets = { chrome: version(111), edge: version(111), firefox: version(114), safari: version(16, 4) };

function built(file: string): string {
  const code = readFileSync(new URL(file, import.meta.url));
  return transform({ filename: file, code, minify: true, targets }).code.toString();
}

describe('the phone stylesheet as the build writes it', () => {
  test('a rule that stops Tailwind moving an element still stops it once minified', () => {
    const css = built('../src/mobile.css');
    const rules = (css.match(/[^{}]*\{[^{}]*\}/g) ?? []).filter((r) => /transform:(?:none|translate\(0,0\))[;!}]/.test(r));
    const sheet = rules.find((r) => r.includes('[data-slot=dialog-content]{'));
    expect(sheet, 'the dialog sheet rule').toBeDefined();
    for (const rule of rules.filter((r) => /translate\(0,0\)/.test(r) || r === sheet)) {
      expect(rule).toMatch(/--tw-translate-x:0(?:px)?[;}!]/);
      expect(rule).toMatch(/--tw-translate-y:0(?:px)?[;}!]/);
    }
  });
});
