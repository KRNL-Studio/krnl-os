import { describe, expect, it } from 'vitest';
import { shipped, mixed } from '../src/theme/builtins';
import { isTheme, type Seeds } from '../src/theme/contract';
import { checkContrast } from '../src/theme/contrast';
import { build, newId, ROLES, seedsOf, takeApart, valueOf, type Parts } from '../src/theme/made/make';
import { isOwn } from '../src/theme/made/own';
import { MADE } from '../src/theme/made/shipped';
import { coloursIn, fromColour, fromPicture } from '../src/theme/made/seeds';
import { hex } from '../src/theme/oklch';
import { hushUnderWords, ratio, world } from '../src/theme/world';

/** The same numbers every time, for colours no one would think of. */
function dice(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const anyColour = (roll: () => number) => '#' + Math.floor(roll() * 0x1000000).toString(16).padStart(6, '0');
const parts = (change: Partial<Parts> = {}, from = mixed): Parts => ({ ...takeApart(from, 'mine', 'Mine'), ...change });
const failures = (p: Parts) => checkContrast(build(p).theme).filter(({ pair }) => !pair.endsWith('line/bg'));

describe('contrast holds by itself', () => {
  const roll = dice(7);
  const seeds = (): Seeds => ({ ground: anyColour(roll), paper: anyColour(roll), ink: anyColour(roll), action: anyColour(roll), spark: anyColour(roll) });

  it('whatever five colours come in', () => {
    for (let i = 0; i < 400; i++) {
      const five = seeds();
      const { theme } = build(parts({ seeds: five }, shipped.themes[i % shipped.themes.length]));
      expect(isTheme(theme) && isOwn(theme.own), JSON.stringify(five)).toBe(true);
      expect(failures(parts({ seeds: five }, shipped.themes[i % shipped.themes.length])), JSON.stringify(five)).toEqual([]);
      // Nothing in it is lost or changed on its way to the core.
      expect(JSON.parse(JSON.stringify(theme))).toEqual(theme);
      // The maker's own colours are where they were put.
      expect([theme.values.frame.surfaces.bg, theme.values.page.surfaces.bg, theme.values.page.actions.attention]).toEqual([five.ground, five.paper, five.action]);
    }
  });
  it('on every grey, where no ink is far away', () => {
    for (let n = 0; n < 256; n += 5) {
      const grey = '#' + n.toString(16).padStart(2, '0').repeat(3);
      expect(failures(parts({ seeds: { ground: grey, paper: grey, ink: grey, action: grey, spark: grey } })), grey).toEqual([]);
    }
  });
  it('with any role set by hand to anything', () => {
    for (let i = 0; i < 300; i++) {
      const kept = Object.fromEntries(Array.from({ length: 1 + Math.floor(roll() * 12) }, () => [`${roll() < 0.5 ? 'frame' : 'page'}.${ROLES[Math.floor(roll() * ROLES.length)]}`, anyColour(roll)]));
      expect(failures(parts({ seeds: seeds(), kept })), JSON.stringify(kept)).toEqual([]);
    }
  });
  it('over its print, once that has sunk', () => {
    for (let i = 0; i < 60; i++) {
      const made = world(build(parts({ seeds: seeds() })).theme);
      const hush = hushUnderWords(made);
      expect(hush).toBeGreaterThan(0);
      expect(hush).toBeLessThanOrEqual(1);
    }
  });
});

it('says which ink moved, and leaves the rest alone', () => {
  const white = { ...seedsOf(mixed), ink: '#ffffff' };
  const { theme, moved } = build(parts({ seeds: white }));
  expect(moved).toEqual([{ role: 'ink', to: 'darker' }]);
  expect(ratio(theme.values.page.text.fg, white.paper)).toBeGreaterThanOrEqual(4.5);
  expect(build(parts()).moved).toEqual([]);
  expect(build(parts({ kept: { 'page.text.muted': '#ffffff' } })).moved).toEqual([{ role: 'page.text.muted', to: 'darker' }]);
  // Both halves cannot share an ink, so the card comes to the paper.
  expect(build(parts({ kept: { 'page.surfaces.card': '#000000' } })).moved).toEqual([{ role: 'page.surfaces.card', to: 'closer' }]);
});

it('draws its print in the lightest thing it has on a dark ground', () => {
  const night = { ground: '#0a0d0b', paper: '#0f1411', ink: '#c9f2d3', action: '#4ade80', spark: '#f4e869' };
  expect(build(parts({ seeds: night })).theme.own!.print!.figure).toBe(night.ink);
  expect(build(parts({ seeds: { ...night, paper: '#fbf8f0', ink: '#2a221d' } })).theme.own!.print!.figure).toBe('#fbf8f0');
});

it('has nothing left of what was taken out again', () => {
  const extra = { drawing: undefined, picture: undefined, rules: undefined, css: 'h1 { margin: 0 }', letters: { words: 'geist', titles: 'serif' } as const };
  const { own } = build(parts({ extra })).theme;
  expect(isOwn(own)).toBe(true);
  expect(Object.keys(own!)).toEqual(['made', 'css', 'letters']);
});

describe('what was not set follows', () => {
  it.each(shipped.themes)('$id starts as it is', (theme) => {
    const { theme: made, moved } = build(takeApart(theme, 'mine', theme.name));
    expect(moved).toEqual([]);
    expect(made.values).toEqual(theme.values);
    expect(made.appearance).toBe(theme.values.page === theme.values.frame ? theme.appearance : made.appearance);
  });
  it('and what was set stays', () => {
    const kept = { 'page.controls.hover': '#ffe0b0' };
    const next = { ...seedsOf(mixed), paper: '#fdf3e4' };
    const { theme } = build(parts({ kept, seeds: next }));
    expect(valueOf(theme, 'page.controls.hover')).toBe('#ffe0b0');
    expect(theme.values.page.surfaces.card).toBe('#fdf3e4');
    // On a dark ground the words are the paper's colour, so they follow it. The ground stays.
    expect(theme.values.frame.surfaces.bg).toBe(mixed.values.frame.surfaces.bg);
    expect(theme.values.frame.text.fg).toBe('#fdf3e4');
  });
  it('when it is opened again', () => {
    const first = build(parts({ seeds: fromColour('#2f6fed', 'some'), kept: { 'frame.controls.line': '#335577' }, corners: 4, text: 18 })).theme;
    const again = takeApart(first, first.id, first.name);
    expect(again.kept).toEqual({ 'frame.controls.line': '#335577' });
    expect(build(again).theme).toEqual(first);
  });
});

it('begins from any one colour with something a person would keep', () => {
  for (let h = 0; h < 360; h += 15)
    for (const l of [0.3, 0.5, 0.7, 0.9])
      for (const amount of ['little', 'some', 'all'] as const) {
        const colour = hex({ l, c: 0.14, h });
        const five = fromColour(colour, amount);
        expect(Object.values(five)).toContain(colour);
        expect(ratio(five.ink, five.paper), `${colour} ${amount}`).toBeGreaterThanOrEqual(7);
        expect(failures(parts({ seeds: five }))).toEqual([]);
      }
});

it('takes the colours of a picture', () => {
  const paint = (...parts: [colour: [number, number, number], share: number][]) => parts.flatMap(([c, n]) => Array.from({ length: n }, () => [...c, 255]).flat());
  const night = fromPicture(paint([[14, 22, 48], 700], [[240, 120, 40], 60], [[250, 240, 210], 40], [[60, 170, 160], 200]))!;
  expect(ratio('#ffffff', night.ground)).toBeGreaterThan(10);
  const day = fromPicture(paint([[232, 226, 210], 800], [[200, 40, 60], 100], [[30, 30, 30], 100]))!;
  expect(ratio('#000000', day.ground)).toBeGreaterThan(10);
  expect(coloursIn(paint([[255, 0, 0], 300], [[0, 0, 255], 100]))).toHaveLength(2);
  expect(fromPicture([0, 0, 0, 0])).toBeNull();
  expect(fromPicture(paint([[128, 128, 128], 50]))).not.toBeNull();
});

describe('the ones that come with the app', () => {
  it.each(MADE)('$name is a whole theme, can be read, and can travel', (theme) => {
    expect(isTheme(theme) && isOwn(theme.own)).toBe(true);
    expect(checkContrast(theme).filter(({ pair }) => !pair.endsWith('line/bg'))).toEqual([]);
    expect(JSON.parse(JSON.stringify(theme))).toEqual(theme);
    // Its maker's five colours needed no help.
    expect(build(takeApart(theme, theme.id, theme.name)).moved).toEqual([]);
  });
  it('have names of their own', () => {
    const all = [...shipped.themes, ...MADE];
    expect([new Set(all.map(({ id }) => id)).size, new Set(all.map(({ name }) => name)).size]).toEqual([all.length, all.length]);
  });
});

it('gives each theme an id of its own', () => {
  expect(newId()).toMatch(/^made-[0-9a-f]{16}$/);
  expect(newId()).not.toBe(newId());
});
