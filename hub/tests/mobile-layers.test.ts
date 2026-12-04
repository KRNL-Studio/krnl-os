// The phone rules that apply to every control of a kind (src/mobile.css, its 2.0 base section) must not beat a
// control's own utility classes. Unlayered CSS wins over every layer, Tailwind's utilities included, so a rule that
// sets `position` on every checkbox outside a layer pulled the library cards' `absolute` tick boxes out of place on
// a phone (gate 2i).
import { readFileSync } from 'node:fs';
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
});
