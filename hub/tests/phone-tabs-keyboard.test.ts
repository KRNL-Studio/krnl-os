// @vitest-environment happy-dom
// Keep room for messages while typing. Framed text areas keep a full touch target.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';

const read = (file: string) => readFileSync(join(__dirname, '../src', file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const css = read('mobile.css');
const PHONE = '@media (max-width: 767px), (max-height: 500px) and (pointer: coarse)';

/** The selector and body of each rule, with the at-rules round it. */
function rules(text: string) {
  const out: { selector: string; body: string; within: string[] }[] = [];
  const stack: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '{') {
      const head = text.slice(start, i).trim();
      const close = text.indexOf('}', i);
      const nextOpen = text.indexOf('{', i + 1);
      if (head.startsWith('@') || (nextOpen !== -1 && nextOpen < close)) {
        stack.push(head);
        start = i + 1;
      } else {
        out.push({ selector: head.replace(/\s+/g, ' '), body: text.slice(i + 1, close).trim(), within: [...stack] });
        i = close;
        start = close + 1;
      }
    } else if (text[i] === '}') {
      stack.pop();
      start = i + 1;
    }
  }
  return out;
}

describe('the bar at the foot of a phone and the keyboard', () => {
  const rule = rules(read('shell/phone-bar.css')).find((r) => r.selector.includes('data-keyboard') && r.selector.endsWith('.phone-bar'));

  test('a phone rule hides the bar while the keyboard is up', () => {
    expect(rule).toBeDefined();
    expect(rule!.body).toBe('display: none;');
    expect(rule!.within).toEqual([PHONE]);
  });

  test('it hides the bar only while a field has the focus, so focus is never in the bar it hides', () => {
    // A button can still have focus while the visual viewport is small. Only a focused field can hide the bar.
    // happy-dom cannot evaluate :has() with :focus reliably, so the behaviour is checked in a real browser.
    expect(rule!.selector).toBe(":root[data-keyboard]:has(:is(input, textarea, [contenteditable='true']):focus) .phone-bar");
  });
});

describe('a text area on a phone', () => {
  const base = rules(css).filter((r) => r.within.join(' ').includes('@layer base') && /min-height: 44px/.test(r.body));

  test('a text area that is not bare gets the 44 px an input gets, in the base layer under its own classes', () => {
    // A title (TitleField) is a text area: it was 28 px tall on a phone, under the 44 px every input has.
    const fields = base.find((r) => r.selector.includes('select'))!;
    expect(fields.within).toEqual([PHONE, '@layer base']);
    const selectors = fields.selector.split(/,\s*(?![^()]*\))/);
    expect(selectors).toContain("textarea:not([data-variant='bare'])");
    document.body.innerHTML = '<textarea id="title" data-title data-variant="bare"></textarea><textarea id="composer" data-variant="bare"></textarea>';
    const matches = (id: string) => selectors.some((s) => document.getElementById(id)!.matches(s));
    expect(matches('title')).toBe(true);
    // A composer's box frames it and takes the touch: its text area does not grow 4 px under the text.
    expect(matches('composer')).toBe(false);
  });
});
