import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { transform } from 'lightningcss';
import { describe, expect, it } from 'vitest';

// The build minifies the CSS with Lightning CSS. Given `transform: none` and `translate: none` in one rule, it
// writes one `transform: translate(0, 0)` and drops `translate`, so Tailwind's `-translate-x-1/2 -translate-y-1/2`
// stayed on and every dialog on a phone sat half off the left of the screen in the built app (dev was fine).
const css = readFileSync(join(__dirname, '../src/mobile.css'), 'utf8');
const minified = transform({ filename: 'mobile.css', code: Buffer.from(css), minify: true }).code.toString();

function rule(selector: string) {
  const at = minified.indexOf(`${selector}{`);
  expect(at, `${selector} is in the minified mobile.css`).toBeGreaterThan(-1);
  return minified.slice(at, minified.indexOf('}', at));
}

describe('mobile.css after the build minifies it', () => {
  it('keeps the phone dialog sheet free of the centring translate', () => {
    expect(rule('[data-slot=dialog-content]')).toMatch(/translate:none!important/);
  });

  it('keeps the full-screen command sheet free of it too', () => {
    expect(rule('[data-slot=command-dialog]')).toMatch(/translate:none/);
  });
});
