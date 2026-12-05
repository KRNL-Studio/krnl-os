// A dialog on a phone is a bottom sheet (spec 3.11): mobile.css takes away the desktop dialog's centring.
// The built bundles minify CSS with lightningcss, which folds `transform: none` and `translate: none` into one
// `transform` and drops the `translate`. Tailwind's -translate-x-1/2 then still moved the sheet half off the
// screen, in the desktop app and the hosted build alike, while the dev server looked right. So this test reads
// the rule as the build emits it.
import fs from 'node:fs';
import path from 'node:path';
import { transform } from 'lightningcss';
import { expect, test } from 'vitest';

const source = fs.readFileSync(path.join(import.meta.dirname, '../src/mobile.css'));

test('the phone sheet still cancels the dialog centring after the build minifies it', () => {
  const { code } = transform({ filename: 'mobile.css', code: source, minify: true });
  const rule = code.toString().match(/\[data-slot=dialog-content\]\{[^}]*\}/)?.[0];
  expect(rule).toBeDefined();
  // Tailwind's translate utilities read these two variables: at 0 the sheet is not moved.
  const cancelled =
    /(^|[;{])translate:none!important/.test(rule!) ||
    (/--tw-translate-x:0!important/.test(rule!) && /--tw-translate-y:0!important/.test(rule!));
  expect(cancelled, rule).toBe(true);
});
