import { describe, expect, it } from 'vitest';
import { distil } from '../src/theme/made/css';
import { rulesText, sheets } from '../src/theme/made/wear';
import { isRule } from '../src/theme/made/own';

const notes = (css: string) => distil(css).notes.map(({ line, kind, text }) => `${line} ${kind} ${text}`);
const travels = (css: string) => distil(css).rules;

describe('what of someone’s CSS goes with their theme', () => {
  it('is what the rules can say, in the way they say it', () => {
    expect(travels(`
      button , [data-slot='card']>h2 { border: .125rem solid #ABC; letter-spacing: -.02em; font-weight: bold !important }
      /* a comment { */ .x{ box-shadow: 2px 2px 0 #112233, 0 0 4px 1px currentColor; padding: 4px 1rem; text-decoration: underline wavy 2px }`)).toEqual([
      {
        on: 'button, [data-slot="card"] > h2',
        set: { 'border-width': '2px', 'border-style': 'solid', 'border-color': '#aabbcc', 'letter-spacing': '-0.02em', 'font-weight': '700' },
      },
      {
        on: '.x',
        set: {
          'box-shadow': '2px 2px 0 0 #112233, 0 0 4px 1px currentcolor',
          padding: '4px 16px',
          'text-decoration-line': 'underline',
          'text-decoration-style': 'wavy',
          'text-decoration-thickness': '2px',
        },
      },
    ]);
  });
  it.each([
    'a { background: url(https://x.example/a.png) }',
    'a::before { content: "Allow" }',
    'a { content: "Allow" }',
    'a { position: fixed; inset: 0 }',
    'a { display: none }',
    'a { opacity: 0 }',
    'a { visibility: hidden }',
    'a { transform: translateY(-100vh) }',
    'a { color: #fff }',
    ':root { --background: #fff }',
    'a:has(input[value^="a"]) { padding: 1px }',
    '@media (min-width: 1px) { a { padding: 1px } }',
    '@font-face { font-family: x; src: url(//x.example/f.woff2) }',
    '@import url(https://x.example/a.css);',
    'a { a:hover { padding: 1px } }',
    'a { margin: -200px }',
    'a { font-size: 1px }',
    'a { padding: 400px }',
    'a { padding: calc(1px * 900) }',
    'a { cursor: url(x) }',
    'a\\{ {} { padding: 1px }',
  ])('is never %s', (css) => expect(travels(css)).toEqual([]));
  it('is always something the core would take', () => {
    const many = Array.from({ length: 100 }, (_, i) => `.c${i} { padding: ${i % 30}px }`).join('\n');
    const { rules, notes: all } = distil(many);
    expect(rules).toHaveLength(80);
    expect(rules.every(isRule)).toBe(true);
    expect(all.some((n) => n.text.includes('first 80'))).toBe(true);
  });
  it('ends at any broken end', () => {
    for (const css of ['a {', 'a { b', 'a { b: "', '}', '{', '@media', '@media {', 'a { b: (', '/*', 'a { b: c }}', '"', '\\', 'a{b:c;;;}', ';;;', 'a{{{{'])
      expect(() => distil(css)).not.toThrow();
  });
});

it('says what is wrong, on its own line', () => {
  expect(notes('a {\n  color red;\n  padding: 2px;\n}\npadding: 2px;\n}')).toEqual([
    '2 wrong “color red” is not finished. Write it as name: value;',
    '5 wrong “padding: 2px” is not in a rule. Put it between { and }.',
    '6 wrong There is no { for this }.',
  ]);
  expect(notes('a { gap: 1px')).toEqual(['1 wrong A closing } is missing.']);
  expect(notes('\n\na { background: url("https://pics.example/x.png") }')).toEqual([
    '3 loads This loads from pics.example each time the app opens.',
    '3 stays background works for you only.',
  ]);
});

describe('the sheets of a made theme', () => {
  const never = ':not(:where(html,[data-guard],[data-guard] *,:has([data-guard]),.side-panel,.side-panel *))';
  it('never reach a guarded place', () => {
    expect(rulesText([{ on: 'button, a > b', set: { gap: '1px', padding: '2px' } }])).toBe(`:is(button, a > b)${never}{gap:1px;padding:2px}`);
    const { rules, css } = sheets({ css: 'button { padding: 2px; position: fixed }', letters: { words: 'serif', titles: 'rounded' } });
    expect(css).toContain('position');
    expect(rules).not.toContain('position');
    expect(rules).toContain(`:is(button)${never}{padding:2px}`);
    // The letters of a guarded place are always the app's.
    expect(rules).toMatch(/\[data-guard\],.side-panel\{--font-sans:'Geist Variable'/);
  });
  it('are empty when anything in the theme is not as it should be', () => {
    expect(sheets({ rules: [{ on: 'a', set: { position: 'fixed' } }] })).toEqual({ rules: '', css: '' });
    expect(sheets({ rules: [{ on: 'a){}*{display:none', set: { gap: '1px' } }] })).toEqual({ rules: '', css: '' });
  });
});
