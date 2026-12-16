// @vitest-environment happy-dom
// Two phone rules in src/mobile.css. A project's row of tabs goes while the keyboard is up for a field, so a chat
// at 390 x 844 keeps room for its messages (spec 4.2). And a text area gets the 44 px touch height an input gets,
// except a bare one (a composer), whose framing box takes the touch.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';

const css = readFileSync(join(__dirname, '../src/mobile.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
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

describe('the tab row and the keyboard', () => {
  const rule = rules(css).find((r) => r.selector.includes("[data-slot='project-tabs-phone']") && r.selector.includes('data-keyboard'));

  test('a phone rule hides the row while the keyboard is up', () => {
    expect(rule).toBeDefined();
    expect(rule!.body).toBe('display: none;');
    expect(rule!.within).toEqual([PHONE]);
  });

  test('it hides the row only while a field has the focus, so focus is never in the row it hides', () => {
    // The page as a phone has it: the header block with the tab row, then a chat's composer.
    document.body.innerHTML = `
      <div data-slot="page-header"><header></header>
        <div data-slot="project-tabs-phone"><nav><a href="/a">Overview</a><a href="/b">Chat</a></nav></div>
      </div>
      <main><textarea aria-label="Message"></textarea><div contenteditable="true"></div></main>`;
    const row = document.querySelector('[data-slot="project-tabs-phone"]')!;
    const root = document.documentElement;
    const hidden = () => row.matches(rule!.selector);

    // The keyboard is up for the composer: the row goes.
    root.setAttribute('data-keyboard', '');
    document.querySelector<HTMLTextAreaElement>('textarea')!.focus();
    expect(hidden()).toBe(true);
    // A page editor counts as a field too.
    document.querySelector<HTMLElement>('[contenteditable]')!.focus();
    expect(hidden()).toBe(true);
    // The keyboard goes down: the row is back.
    root.removeAttribute('data-keyboard');
    expect(hidden()).toBe(false);
    // A pinch zoom shrinks the visual viewport too, so data-keyboard can be set with no field focused: the row stays,
    // and so does the focus on a tab in it.
    document.querySelector<HTMLElement>('[contenteditable]')!.blur();
    root.setAttribute('data-keyboard', '');
    row.querySelector<HTMLAnchorElement>('a')!.focus();
    expect(hidden()).toBe(false);
    root.removeAttribute('data-keyboard');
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
    document.body.innerHTML = '<textarea id="title"></textarea><textarea id="composer" data-variant="bare"></textarea>';
    const matches = (id: string) => selectors.some((s) => document.getElementById(id)!.matches(s));
    expect(matches('title')).toBe(true);
    // A composer's box frames it and takes the touch: its text area does not grow 4 px under the text.
    expect(matches('composer')).toBe(false);
  });
});
