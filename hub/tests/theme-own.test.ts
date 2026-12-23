import { describe, expect, it } from 'vitest';
import { isOwn, isRule } from '../src/theme/made/own';
import { isTheme, readTheme } from '../src/theme/contract';
import { mixed } from '../src/theme/builtins';
import fixture from './fixtures/theme-own.json';

const { own, cases, sets, selectors } = fixture as unknown as {
  own: Record<string, unknown>;
  cases: [string, unknown, boolean][];
  sets: [string, unknown, boolean][];
  selectors: [string, boolean][];
};

/** The fixture writes its long values short: `times` repeats one, and `ring` is a round outline of that many points. */
function long(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) return value;
  if ('ring' in value) {
    const n = value.ring as number;
    return [Array.from({ length: n }, (_, i) => (2 * Math.PI * i) / n).flatMap((a) => [Math.round(200 * Math.cos(a)) + 0, Math.round(200 * Math.sin(a)) + 0])];
  }
  if (!('times' in value)) return value;
  const [one, n] = value.times as [string | unknown[], number];
  return typeof one === 'string' ? one.repeat(n) : Array.from({ length: n }, () => one).flat();
}

// The core reads the same fixture: krnl/crates/krnl-api/src/functions/appearance/tests.rs.
describe('what a maker adds to a theme', () => {
  it('takes everything a maker can add', () => expect(isOwn(own)).toBe(true));
  it.each(cases)('%s %j: %s', (path, value, good) => {
    const changed = structuredClone(own);
    const keys = path.split('/').slice(1);
    const last = keys.pop()!;
    const holder = keys.reduce((at, key) => at[key] as Record<string, unknown>, changed);
    holder[last] = long(value);
    expect(isOwn(changed)).toBe(good);
  });
  it.each(sets)('%s: %j: %s', (name, value, good) => expect(isRule({ on: 'a', set: { [name]: value } })).toBe(good));
  it.each(selectors)('%j {}: %s', (on, good) => expect(isRule({ on, set: { gap: '1px' } })).toBe(good));
});

it('is a part of a theme that need not be there', () => {
  expect(isTheme({ ...mixed, own })).toBe(true);
  expect(isTheme({ ...mixed, own: [] })).toBe(false);
  expect(isTheme({ ...mixed, own: { print: { deep: 'url(x)' } } })).toBe(false);
  expect(readTheme({ ...mixed, own })?.own).toEqual(own);
});
