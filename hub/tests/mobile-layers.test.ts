// The phone rules that apply to every control of a kind (src/mobile.css, its 2.0 base section) must not beat a
// control's own utility classes. Unlayered CSS wins over every layer, Tailwind's utilities included, so a rule that
// sets `position` on every checkbox outside a layer pulled the library cards' `absolute` tick boxes out of place on
// a phone (gate 2i).
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const css = readFileSync(new URL('../src/mobile.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

/** Each rule's selector and body, with the at-rules it sits in. */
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
        out.push({ selector: head.replace(/\s+/g, ' '), body: text.slice(i + 1, close), within: [...stack] });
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

describe('phone rules for every control of a kind', () => {
  it('reads the layers a rule sits in', () => {
    const found = rules('@media (x) { @layer base { .a { position: relative; } } .b { color: red; } }');
    expect(found).toEqual([
      { selector: '.a', body: ' position: relative; ', within: ['@media (x)', '@layer base'] },
      { selector: '.b', body: ' color: red; ', within: ['@media (x)'] },
    ]);
  });

  it('place a role-wide control in the base layer, under its own classes', () => {
    const loose = rules(css).filter(
      (r) =>
        /^(\[role='[\w]+'\](, )?)+$/.test(r.selector) &&
        /(^|;)\s*(position|display|width|height)\s*:/.test(r.body) &&
        !r.within.some((w) => w.startsWith('@layer')),
    );
    expect(loose.map((r) => `${r.selector} {${r.body}}`)).toEqual([]);
  });

  it('let a dialog that pads its own parts keep them flush with the sheet (gate 5)', () => {
    // The sheet's 24 20 padding is unlayered, so it beat New issue's `p-0`: its footer sat 40 px in and 20 px up.
    const all = rules(css);
    const sheet = all.find((r) => r.selector === "[data-slot='dialog-content']" && /padding:/.test(r.body));
    expect(sheet).toBeDefined();
    const flush = all.find((r) => r.selector === "[data-slot='dialog-content'].p-0");
    expect(flush?.body).toMatch(/padding:\s*0 0 env\(safe-area-inset-bottom\)/);
    expect(all.indexOf(flush!)).toBeGreaterThan(all.indexOf(sheet!));
  });
});

// A phone rule for a slot no component renders styles nothing. The command search's `input-group` rule outlived its
// component (U52, U53): this fails when a component goes and its phone rule stays.
describe('phone rules name slots that exist', () => {
  const src = fileURLToPath(new URL('../src/', import.meta.url));
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? files(join(dir, e.name)) : /(?<!\.test)\.tsx?$/.test(e.name) ? [join(dir, e.name)] : [],
    );
  const code = files(src).map((f) => readFileSync(f, 'utf8')).join('\n');

  it('every data-slot in mobile.css is a slot some component renders', () => {
    const slots = [...new Set([...css.matchAll(/data-slot=['"]([\w-]+)['"]/g)].map((m) => m[1]))];
    expect(slots.length).toBeGreaterThan(30);
    // `data-slot="x"` in JSX, `'data-slot': 'x'` in props, or `slot: 'x'` in the sidebar's render state.
    const renders = (slot: string) => new RegExp(`(?:data-slot=\\{?\\s*|["']?data-slot["']?\\s*:\\s*|\\bslot:\\s*)["'\`]${slot}["'\`]`).test(code);
    const missing = slots.filter((slot) => !renders(slot));
    expect(missing).toEqual([]);
  });
});

// mobile.css sits outside every layer, so it already beats the components' Tailwind classes: `!important` there only
// hid which rule wins (U52). It stays where a declaration must beat another `!important`, an unlayered rule of greater
// specificity or a running animation, each named here with what it beats.
describe('phone rules use !important only where they must', () => {
  const allowed: Record<string, string> = {
    "[data-slot='button']::before { content }": 'selection-bar.css draws the hairline before Clear with a more specific selector',
    "input:not([type='checkbox'], [type='radio']), textarea:not(.font-display), select, [contenteditable='true'] { font-size }":
      'iOS zooms into a field under 16 px, and the editors set their own sizes in unlayered CSS',
    "[data-slot='dialog-content'] { transform }": "the dialog's enter keyframes animate transform, and an animation beats normal rules",
    ".bn-container [data-content-type='heading'] [contenteditable='true'] { font-size }": 'the 16 px field rule above is !important',
    '.bn-suggestion-menu, .bn-toolbar { max-width }': "BlockNote's own stylesheet sets the toolbar's width, unlayered",
  };

  it('names every declaration that keeps it', () => {
    const kept = rules(css).flatMap((r) =>
      r.body
        .split(';')
        .filter((d) => d.includes('!important'))
        .map((d) => `${r.selector} { ${d.slice(0, d.indexOf(':')).trim()} }`),
    );
    expect(kept.sort()).toEqual(Object.keys(allowed).sort());
  });
});
