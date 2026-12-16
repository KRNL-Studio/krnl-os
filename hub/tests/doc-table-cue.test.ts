import { readFileSync } from 'node:fs';
import { describe, expect, it, test } from 'vitest';

/**
 * F40: at phone width a wide table scrolls inside its own box. A fade on the right edge alone
 * read as a table cut short, so a round arrow shows on that edge while there is more to see.
 * BlockNoteRender sets data-more on the scrolling box; editor.css draws the cue from it.
 */
const css = readFileSync(new URL('../src/docs/editor.css', import.meta.url), 'utf8');

/** The body of the first `@media` block whose query mentions `query`. */
function media(query: string) {
  const at = css.indexOf(`@media (${query})`);
  expect(at, `editor.css has @media (${query})`).toBeGreaterThan(-1);
  let depth = 0;
  for (let i = css.indexOf('{', at); i < css.length; i++) {
    if (css[i] === '{') depth++;
    if (css[i] === '}' && --depth === 0) return css.slice(at, i + 1);
  }
  throw new Error('unclosed @media block');
}

/** Each rule of a block as its selectors and declarations, comments dropped. */
function rules(block: string) {
  const body = block.slice(block.indexOf('{') + 1).replace(/\/\*[\s\S]*?\*\//g, '');
  return [...body.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
    selectors: m[1].split(',').map((s) => s.trim()),
    body: m[2],
  }));
}

/** The declarations of the rule whose selectors are exactly `selectors`. */
function rule(block: string, ...selectors: string[]) {
  const found = rules(block).find((r) => r.selectors.join('|') === selectors.join('|'));
  expect(found, `a rule for ${selectors.join(', ')}`).toBeDefined();
  return found!.body;
}

describe('a wide table at phone width shows that it scrolls', () => {
  const phone = media('max-width: 767px');
  const more = ":has(> .tableWrapper[data-more='true'])";

  it('fades the right edge while there is more table', () => {
    expect(rule(phone, ".document-editor [data-content-type='table'] .tableWrapper[data-more='true']")).toMatch(
      /mask-image:\s*linear-gradient\(to right/,
    );
  });

  it('draws an arrow on that edge, outside the scrolling box, that taps go through', () => {
    const block = ".document-editor .bn-block-content[data-content-type='table']";
    expect(rule(phone, block)).toMatch(/position:\s*relative/);
    const shared = rule(phone, `${block}${more}::after`, `${block}${more}::before`);
    expect(shared).toMatch(/content:\s*''/);
    expect(shared).toMatch(/position:\s*absolute/);
    expect(shared).toMatch(/right:\s*\d+px/);
    expect(shared).toMatch(/pointer-events:\s*none/);
    expect(shared).toMatch(/transition:\s*none/);
    expect(rule(phone, `${block}${more}::after`)).toMatch(/border-radius:\s*9999px/);
    expect(rule(phone, `${block}${more}::before`)).toMatch(/mask:.*var\(--table-more-arrow\)/);
    expect(rule(phone, '.document-editor')).toMatch(/--table-more-arrow:\s*url\("data:image\/svg\+xml/);
  });

  it('only while there is more to see', () => {
    const cues = rules(phone)
      .flatMap((r) => r.selectors)
      .filter((s) => s.includes("data-content-type='table'") && /::(after|before)$/.test(s));
    expect(cues.length).toBeGreaterThan(0);
    for (const s of cues) expect(s).toContain("[data-more='true']");
  });
});

test("the cue covers every width mobile.css treats as a phone, so its table label never shows as well", () => {
  const mobile = readFileSync(new URL('../src/mobile.css', import.meta.url), 'utf8');
  const query = '(max-width: 767px), (max-height: 500px) and (pointer: coarse)';
  expect(mobile).toContain(`@media ${query}`);
  expect(css).toContain(`@media ${query}`);
});
