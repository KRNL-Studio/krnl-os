import { readdirSync, readFileSync } from 'node:fs';
import postcss, { type Rule } from 'postcss';
import { expect, test } from 'vitest';
import { audit, ratchet } from '../scripts/design-system.mjs';
import { hints, scan } from '../scripts/motion.mjs';

const file = 'src/Card.tsx';
const rules = (source: string, path = file) => scan(path, source).map((f: { rule: string }) => f.rule);

test.each([
  'width',
  'height',
  'top',
  'left',
  'right',
  'bottom',
  'margin',
  'padding',
  'margin-top',
  'grid-template-rows',
])('layout transitions on %s in utilities and stylesheets', (property) => {
  expect(rules(`cn("md:transition-[opacity,${property}]")`)).toEqual(['transition']);
  for (const path of ['src/card.css', 'public/canvas/card.css'])
    expect(rules(`.x {transition: opacity 1s,\n ${property} var(--dur-base);}`, path)).toEqual(['transition']);
});

test('checks variants, templates and CSS apply, without counting comments or token durations', () => {
  expect(rules("cn('hover:duration-100 duration-0 duration-(--dur-fast)', `backdrop-blur-sm`)")).toEqual([
    'duration',
    'blur',
  ]);
  expect(
    rules('.x { @apply duration-300 backdrop-blur; transition: transform var(--dur-slow); }', 'src/x.css'),
  ).toEqual(['duration', 'blur']);
  expect(
    rules('// el.scrollIntoView()\nreveal(el); el?.scrollIntoView(); el.scrollIntoView?.()', 'public/canvas/x.js'),
  ).toEqual(['scroll', 'scroll']);
  // An editor's own transaction keeps the caret in sight; an element is never one, whatever it is called.
  expect(rules('dispatch(state.tr.setSelection(end).scrollIntoView()); tr.scrollIntoView({ block: "end" })', 'public/canvas/x.js')).toEqual(['scroll']);
});

test.each([
  ['animate-spin', 'src/components/WorkingIcon.tsx'],
  ['animate-pulse', 'src/homes/HomeBadge.tsx'],
  ['animate-caret-blink', 'src/components/ui/input-otp.tsx'],
])('only the approved component can use %s', (name, path) => {
  const source = `<i className="motion-safe:${name}" />`;
  expect(rules(source)).toEqual(['loop']);
  expect(rules(source, path)).toEqual([]);
});

test('the working mark is brisk, looks smooth, and leaves every second frame free for a key', () => {
  const turn = /--animate-spin: spin ([\d.]+)s steps\((\d+)\) infinite;/.exec(readFileSync('src/index.css', 'utf8'));
  const [seconds, steps] = [Number(turn?.[1]), Number(turn?.[2])];
  expect(seconds).toBeGreaterThanOrEqual(0.6);
  expect(seconds).toBeLessThanOrEqual(0.8);
  // Fewer changes a second than film has can be seen one by one. More than 30, and the browser queues a key behind them.
  expect(steps / seconds).toBeGreaterThanOrEqual(24);
  expect(steps / seconds).toBeLessThanOrEqual(30.01);
});

test('nothing gives the working mark a turn of its own: it is still, or it is the one in the theme', () => {
  const sheets = readdirSync('src', { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith('.css'));
  const own = sheets.flatMap((name) => {
    const found: string[] = [];
    postcss.parse(readFileSync(`src/${name}`, 'utf8')).walkDecls(/^(?:animation|will-change)/, (decl) => {
      const { parent } = decl;
      if (parent?.type === 'rule' && (parent as Rule).selector.includes('.animate-spin') && decl.value !== 'none') found.push(`${name}: ${decl}`);
    });
    return found;
  });
  expect(sheets.length).toBeGreaterThan(10);
  expect(own).toEqual([]);
});

test('a new or stale motion allowance fails even when the baseline changes too', () => {
  const one = { [file]: { blur: 1 } };
  const finding = audit(scan(file, "cn('backdrop-blur')"), []);
  const options = { name: 'motion', prefix: '', hints };
  expect(ratchet(finding, one, {}, options)).toHaveLength(1);
  expect(ratchet(finding, {}, one, options)).toHaveLength(1);
  expect(ratchet(finding, one, one, options)).toEqual([]);
  expect(ratchet(audit([], []), one, one, options)[0]).toContain('motion-baseline.json');
});
