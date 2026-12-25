import { expect, test } from 'vitest';
import { audit, ratchet, scan } from '../scripts/design-system.mjs';

const file = 'pages/Example.tsx';
const rules = (source: string, path = file) => scan(path, source).map((f: { rule: string }) => f.rule);

test.each([
  '#abc',
  '#abcd',
  '#121212',
  '#112233ff',
  'rgb(1 2 3)',
  'rgba(1,2,3,.1)',
  'hsl(0 50% 40%)',
  'oklch(20% 0.1 30)',
  'rebeccapurple',
])('literal %s in TS and CSS', (value) => {
  expect(rules(`const ink = '${value}'`, 'example.ts')).toEqual(['literal']);
  expect(rules(`.x { color: ${value} }`, 'example.css')).toEqual(['literal']);
});

test('only token definitions can set fixed colours in index.css', () => {
  expect(
    rules('@theme inline { --color-a: red } :root { --a: #fff } .dark { --a: #000 } .x { color: blue }', 'index.css'),
  ).toEqual(['literal']);
  expect(rules('/* #fff */ .x { color: var(--foreground); background: currentColor }', 'example.css')).toEqual([]);
  expect(rules('// text-red-500\nconst a = <span className="text-foreground bg-card" />')).toEqual([]);
});

test('only the shipped theme data can declare colours in the theme directory', () => {
  const colour = "const ink = '#123456'";
  expect(rules(colour, 'theme/builtins.ts')).toEqual([]);
  expect(rules(colour, 'theme/resolver.ts')).toEqual(['literal']);
  expect(rules(colour, 'theme/other.ts')).toEqual(['literal']);
  expect(rules("const classes = 'text-red-500'", 'theme/builtins.ts')).toEqual(['palette']);
});

test('class strings include variants, templates and CSS apply', () => {
  expect(rules('const a = `hover:bg-white/50 ${x} dark:text-black ring-red-500`')).toEqual(Array(3).fill('palette'));
  expect(rules('.x { @apply border-y-rose-500; }', 'a.css')).toEqual(['palette']);
  expect(
    rules("cn('bg-[var(--x)] text-[1em] rounded-t-[5px] shadow-[0_1px_2px] focus:z-[1] [font-size:17px]')"),
  ).toEqual(Array(6).fill('arbitrary'));
  expect(rules("cn('sm:px-[54px] -mt-[8px] h-[32px] gap-[0.5rem] max-w-[12rem]')")).toEqual(Array(5).fill('spacing'));
  expect(rules("cn('max-h-[85dvh] h-[calc(100%-1rem)] gap-[7px] rounded-lg text-sm shadow-float z-1 px-2')")).toEqual(
    [],
  );
});

test('a line height is one of the names, or follows the text size', () => {
  for (const line of ['1.45', '18px', '1.2em', 'normal', 'var(--row-line)', 'calc(1em + 2px)'])
    expect(rules(`.x { line-height: ${line} }`, 'a.css'), line).toEqual(['leading']);
  for (const line of ['inherit', 'var(--leading-tight)', 'var(--h-20)', 'var(--text-ui-figure)'])
    expect(rules(`.x { line-height: ${line} }`, 'a.css'), line).toEqual([]);
  // A font without a line puts the browser's own back.
  expect(rules('.x { font: 500 1em var(--font-mono) } .y { font: 500 1em/1.2 var(--font-mono) }', 'a.css')).toEqual([
    'leading',
    'leading',
  ]);
  expect(rules('.x { font: inherit } .y { font: 500 1em/var(--leading-none) var(--font-mono) }', 'a.css')).toEqual([]);
  // The names are the one place with numbers, and a size may only be paired with a name.
  expect(
    rules('@theme static { --leading-tight: 1.15; --text-sm--line-height: var(--leading-normal) }', 'index.css'),
  ).toEqual([]);
  expect(rules('@theme static { --text-sm--line-height: 18px }', 'index.css')).toEqual(['leading']);

  expect(
    rules(
      "cn('leading-5 leading-[1.3] sm:leading-(--row) leading-loose text-sm/6 text-[1em]/[1.2] [line-height:1]')",
    ).filter((r) => r === 'leading'),
  ).toHaveLength(7);
  expect(rules("cn('leading-none leading-relaxed leading-(--h-16) text-foreground/50 the leading-edge')")).toEqual([]);
  expect(rules('const a = <i style={{ lineHeight: 1.2 }} />')).toEqual(['leading']);
  expect(rules('const a = <i style={{ lineHeight: "var(--leading-none)" }} />')).toEqual([]);
});

test('inline styles include computed values and local style objects', () => {
  expect(
    rules('const a = <i style={{ backgroundColor: c, fontSize: 15, borderTopLeftRadius: r, height: rect.height }} />'),
  ).toEqual(['inline', 'inline', 'inline', 'layout']);
  expect(rules('const a = {color: value}; const b = <i style={{ ...a }} />')).toEqual(['inline']);
  expect(
    rules(
      'const a = <i style={{ color: "var(--foreground)", fontSize: "var(--text-md)", borderRadius: "var(--radius-md)" }} />',
    ),
  ).toEqual([]);
});

test.each(['button', 'input', 'select', 'textarea'])('styled %s belongs in ui', (tag) => {
  const sample = `<${tag} className={classes} />`;
  expect(rules(sample, 'components/Test.tsx')).toEqual(['control']);
  expect(rules(sample, 'components/ui/test.tsx')).toEqual([]);
  expect(rules(`React.createElement('${tag}', {style: {}})`)).toEqual(['control']);
  expect(rules(`<Button render={<${tag} />} />`)).toEqual([]);
});

test('the independent designs have narrow paths', () => {
  for (const path of [
    'pages/Landing.tsx',
    'pages/landing/landing.css',
    'releases/logos.tsx',
    'devmode/embed/overlay.ts',
    'devmode/embed/panel.ts',
    'devmode/embed/frame.ts',
  ])
    expect(scan(path, "const c = 'red'")).toEqual([]);
  expect(rules("const c = 'red'", 'devmode/embed/shots.ts')).toEqual(['literal']);
});

test('an escape accounts for one exact value and needs a reason', () => {
  const data = { file, rule: 'inline', values: ['color: project.ink'], reason: 'Stored project colour' };
  const findings = scan(file, '<i style={{ color: project.ink }} />');
  expect(audit(findings, [data])).toMatchObject({ escaped: 1, remaining: [], errors: [] });
  expect(audit([...findings, ...findings], [data]).remaining).toHaveLength(1);
  expect(audit(findings, [{ ...data, reason: ' ' }]).errors).toHaveLength(1);
  expect(audit([], [data]).errors).toHaveLength(1);
  expect(audit(scan(file, '<i style={{ color: other }} />'), [data]).escaped).toBe(0);
});

test('a baseline is exact per file and rule and can only shrink', () => {
  const one = { [file]: { literal: 1 } };
  const two = { [file]: { literal: 2 } };
  const result = audit(scan(file, "const a = 'red'"), []);
  expect(ratchet(result, one, two)).toEqual([]);
  expect(ratchet(result, {}, {})).toHaveLength(1);
  expect(ratchet(result, two, two)).toHaveLength(1);
  expect(ratchet(audit([], []), one, one)).toHaveLength(1);
  const rise = audit(scan(file, "const a = ['red','blue']"), []);
  expect(ratchet(rise, one, one).length).toBeGreaterThan(0);
  expect(ratchet(rise, two, one)).toHaveLength(1);
  expect(ratchet(result, one, { 'other.tsx': { literal: 2 } })).toHaveLength(1);
  expect(ratchet(result, one, { [file]: { palette: 2 } })).toHaveLength(1);
});
