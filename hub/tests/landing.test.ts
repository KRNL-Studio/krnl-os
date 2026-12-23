// @vitest-environment happy-dom
// The home page (src/pages/Landing.tsx): what it says with every promise off and on, its links, its colours, and the sums
// behind its moving parts. tests/screens/landing.spec.ts tries the page itself in a browser.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { act, createElement as h } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { BUDGET, startingScripts, swap } from '../scripts/homePage';
import { visiblePages } from '../src/lib/legal';
import { Landing } from '../src/pages/Landing';
import { crowd } from '../src/pages/landing/crowd';
import { FACTS } from '../src/pages/landing/facts';
import { DIVE, heroMotion } from '../src/pages/landing/heroMotion';
import { LINKS } from '../src/pages/landing/links';
import { LIVE, type Live } from '../src/pages/landing/live';
import { nextOf } from '../src/pages/landing/roving';
import { AIS, arrival, DELETING, LEVELS, outcome, RULES } from '../src/pages/landing/rules';
import { inksOf, THEME_NAMES, THEMES } from '../src/pages/landing/themes';
import * as day from '../src/pages/landing/timeline';
import { ASKS, viewsFor } from '../src/pages/landing/views';
import { MARK } from '../src/shell/mark';
import { PLANS } from '../shared/pricing';

const HUB = path.resolve(import.meta.dirname, '..');
const css = readFileSync(path.join(HUB, 'src/pages/landing/landing.css'), 'utf8');
const styled = (sheet: string) =>
  new Set(sheet.replace(/\/\*[^]*?\*\/|@import[^;]*;|:\s[^;{}]*;/g, '').match(/\.[a-z][\w-]*/g) ?? []);

const every = (on: boolean): Live => ({
  noCardTrial: on,
  aiPermissions: on,
  sharedMemory: on,
  projectSharing: on,
});
const html = (live: Live) => {
  const page = document.createElement('div');
  page.innerHTML = renderToString(h(Landing, { live }));
  return page;
};
const words = (page: Element) => page.textContent!.replace(/\s+/g, ' ');

describe('what the page says', () => {
  test('every promise is said, as the product does all of it', () => {
    expect(LIVE).toEqual(every(true));
  });

  test('with every promise off, no section or sentence depends on one', () => {
    const page = html(every(false));
    expect([...page.querySelectorAll('main > section')].map((s) => s.id)).toEqual([
      'hero',
      'why',
      'day',
      'inside',
      'teams',
      'pricing',
      'end',
    ]);
    const text = words(page);
    expect(text).not.toMatch(/[Nn]o card|Ask me|About me|pauses|5 guests|\bComment\b/);
    expect(text).toContain('You need a card to start');
    expect(text).toContain('They can view the projects you choose, and nothing else.');
    expect(text).toContain('What Claude writes down today, Codex and ChatGPT can read tomorrow.');
  });

  test('with every promise on, each one has its place', () => {
    const page = html(every(true));
    expect([...page.querySelectorAll('main > section')].map((s) => s.id)).toEqual([
      'hero',
      'why',
      'day',
      'inside',
      'memory',
      'control',
      'teams',
      'pricing',
      'end',
    ]);
    const text = words(page);
    expect(text).toContain('14 days free. No card.');
    expect(text).toContain('Your workspace pauses');
    expect(text).toContain('Every AI you connect reads it first.');
    expect(text).toContain('Every AI you use, and 5 guests.');
    expect(text).not.toContain('You need a card');
  });

  test.each(Object.keys(LIVE) as (keyof Live)[])('%s can be turned on by itself', (name) => {
    const alone = words(html({ ...every(false), [name]: true }));
    expect(alone).not.toBe(words(html(every(false))));
    expect(alone.match(/undefined|NaN|null|\[object/)).toBeNull();
  });

  test.each([false, true])('it is plain British English (every promise %s)', (on) => {
    const text = words(html(every(on)));
    expect(text).not.toMatch(/[—–]/);
    expect(text).not.toMatch(/\b(color|center|organize|behavior|favorite)\b/i);
  });

  test('it has one h1, and no heading level is skipped', () => {
    const page = html(every(true));
    const levels = [...page.querySelectorAll('h1, h2, h3, h4')]
      .filter((e) => !e.closest('[aria-hidden="true"]'))
      .map((e) => Number(e.tagName[1]));
    expect(levels.filter((l) => l === 1)).toHaveLength(1);
    expect(levels[0]).toBe(1);
    levels.forEach((level, i) => expect(level - (levels[i - 1] ?? 0)).toBeLessThanOrEqual(1));
  });

  test('every button and link has a name, and every drawing is hidden from a screen reader', () => {
    const page = html(every(true));
    for (const e of page.querySelectorAll('button, a, [role="slider"], [role="radiogroup"], [role="tablist"]'))
      expect(e.getAttribute('aria-label') || e.textContent!.trim(), e.outerHTML.slice(0, 120)).toBeTruthy();
    for (const e of page.querySelectorAll('.print')) expect(e.closest('[aria-hidden="true"]')).not.toBeNull();
  });
});

describe('the plans', () => {
  const [solo, team] = PLANS;
  test('the prices are the ones we charge', () => {
    const plans = [...html(every(false)).querySelectorAll('.plan')].map(words);
    expect(plans).toHaveLength(3);
    expect(plans[0]).toContain(`${solo.name}$${solo.monthly}a month`);
    expect(plans[1]).toContain(`$${team.monthly * 3}a month`);
    expect(plans[1]).toContain(`$${team.monthly} a person, for two people or more. Each also gets a private Personal workspace. Guests and AIs are free.`);
    expect(plans[2]).toContain('at home or at work');
  });
});

describe('links', () => {
  const hrefs = (live: Live) =>
    new Map([...html(live).querySelectorAll('a')].map((a) => [words(a).trim(), a.getAttribute('href')!]));

  test('the ones a visitor looks for are there', () => {
    const all = hrefs(every(false));
    expect(Object.fromEntries(['Sign in', 'Docs', 'Source', 'Privacy', 'Terms'].map((n) => [n, all.get(n)]))).toEqual({
      'Sign in': '/signin',
      'Docs': LINKS.docs,
      'Source': 'https://github.com/KRNL-Studio/krnl-os',
      'Privacy': '/privacy',
      'Terms': '/terms',
    });
    const start = [...html(every(false)).querySelectorAll('a')].filter((a) => words(a).trim() === 'Start free');
    expect(start.length).toBeGreaterThan(3);
    for (const a of start) expect(a.getAttribute('href')).toBe('https://app.krnlcloud.app/signup');
  });

  test('none of them is dead', () => {
    const page = html(every(true));
    const pages = new Set([...visiblePages.map(({ slug }) => `/${slug}`), '/signin']);
    const repo = `${LINKS.source}/`;
    for (const href of new Set([...page.querySelectorAll('a')].map((a) => a.getAttribute('href')!))) {
      if (href.startsWith('#')) expect(page.querySelector(href), href).not.toBeNull();
      else if (href.startsWith('/')) expect(pages, href).toContain(href);
      else if (href.startsWith(repo))
        expect(
          existsSync(path.join(HUB, '..', href.slice(repo.length).replace(/^(tree|blob)\/main\//, ''))),
          href,
        ).toBe(true);
      else expect([LINKS.start, LINKS.source, LINKS.studio]).toContain(href);
    }
  });
});

describe('colours', () => {
  /** The custom properties of a theme, as landing.css has them: the page's own, then the theme's over them. */
  const tokens = (theme: string) => {
    const read = (block: string | undefined) =>
      Object.fromEntries(
        [...(block ?? '').matchAll(/--([\w-]+):\s*([^;]+);/g)].map(([, name, value]) => [name, value]),
      );
    const own = {
      ...read(css.match(/\n\.landing \{([^}]*)\}/)![1]),
      ...read(css.match(new RegExp(`\\n\\.landing\\[data-theme='${theme}'\\] \\{([^}]*)\\}`))?.[1]),
    };
    return (name: string): string => {
      let value = name;
      while (!value.startsWith('#')) value = own[value.replace(/^var\(--|\)$/g, '')];
      return value;
    };
  };
  const light = (hex: string) => {
    const full = hex.length === 4 ? hex.replace(/\w/g, '$&$&') : hex;
    const [r, g, b] = [1, 3, 5].map((i) => {
      const v = Number.parseInt(full.slice(i, i + 2), 16) / 255;
      return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (a: string, b: string) => {
    const [low, high] = [light(a), light(b)].sort((x, y) => x - y);
    return (high + 0.05) / (low + 0.05);
  };

  test.each(THEME_NAMES)('%s: the prints and the page have the same inks', (name) => {
    const token = tokens(name);
    const theme = THEMES[name];
    expect({ night: theme.night, hot: theme.hot, print: theme.print }).toEqual({
      night: token('night'),
      hot: token('hot'),
      print: token('print'),
    });
    // The button's swatch is the app's own frame and sheet.
    expect({ frame: theme.frame, sheet: theme.sheet }).toEqual({
      frame: token('app-frame'),
      sheet: token('app-sheet'),
    });
    expect(inksOf(name).paper).toEqual(inksOf(name === 'ink' ? 'mixed' : name).paper);
  });

  test.each(THEME_NAMES)('%s: words and focus rings can be read (WCAG AA)', (name) => {
    const token = tokens(name);
    const found: string[] = [];
    const check = (least: number, ...pairs: [string, string][]) => {
      for (const [ink, ground] of pairs) {
        const ratio = contrast(token(ink), token(ground));
        if (ratio < least) found.push(`${ink} on ${ground}: ${ratio.toFixed(2)}`);
      }
    };
    check(
      4.5,
      ['chalk', 'night'],
      ['quiet', 'night'],
      ['#c9c7bd', 'night'],
      ['chalk', 'frame'],
      ['quiet', 'frame'],
      ['ink', 'sheet'],
      ['mute', 'sheet'],
      ['ink', 'flat'],
      ['ink', 'chalk'],
      ['chalk', 'ink'],
      ['#5c5b53', 'chalk'],
      ['said', '#fffefa'],
      ['app-text', 'app-frame'],
      ['app-quiet', 'app-frame'],
      ['app-ink', 'app-sheet'],
      ['app-mute', 'app-sheet'],
      ['app-said', 'app-sheet'],
      ['app-sheet', 'app-ink'],
      ['app-tile-ink', 'app-tile'],
    );
    // Large words, and the ring round whatever has the focus.
    check(3, ['chalk', 'flat'], ['hot', 'night'], ['hot', 'frame'], ['ink', 'sheet'], ['ink', 'flat']);
    expect(found).toEqual([]);
  });
});

// After a sign-out the app shows this page with its own styles still loaded.
test('no other stylesheet styles the names this page uses', () => {
  const src = path.join(HUB, 'src');
  const mine = styled(css);
  const shared = readdirSync(src, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.css') && !file.includes('landing'))
    .flatMap((file) => [...styled(readFileSync(path.join(src, file), 'utf8'))].filter((name) => mine.has(name)));
  // The picture engine draws on both.
  expect(new Set(shared)).toEqual(new Set(['.print', '.print-still']));
});

describe('the app panel', () => {
  const press = (page: Element, name: string) => {
    const button = [...page.querySelectorAll('.app button')].find(
      (b) => (b.getAttribute('aria-label') ?? words(b)) === name,
    );
    if (!button) throw new Error(`no button is called ${name}`);
    act(() => button.dispatchEvent(new MouseEvent('click', { bubbles: true })));
  };
  const headline = (page: Element) => words(page.querySelector('.app h3')!);
  let page: HTMLElement;
  let root: Root;
  beforeEach(() => {
    page = document.body.appendChild(document.createElement('div'));
    root = createRoot(page);
    act(() => root.render(h(Landing, { live: every(true) })));
  });
  afterEach(() => {
    act(() => root.unmount());
    page.remove();
  });

  test('Today counts down as things are answered, says what happened, and starts again', () => {
    expect(headline(page)).toBe('Three things need you.');
    for (const [ask, left] of ASKS.map(
      (a, i) => [a, ['Two things need', 'One thing needs', 'Nothing needs'][i]] as const,
    )) {
      press(page, `${ask.answers[0].say}: ${ask.name}`);
      expect(headline(page)).toBe(`${left} you.`);
      expect(words(page.querySelector('.app [role="status"]')!)).toBe(ask.answers[0].then);
      // The button that was pressed has gone. The focus is on the next one, not lost.
      expect(document.activeElement?.closest('.picks')).not.toBeNull();
    }
    press(page, 'Start again');
    expect(headline(page)).toBe('Three things need you.');
  });

  test('what is answered in the Inbox no longer waits on Today', () => {
    const tab = (name: string) => page.querySelector(`.app [role="tab"][id$="${name}"]`)!;
    press(page, 'Inbox');
    expect(tab('inbox').hasAttribute('data-waiting')).toBe(true);
    press(page, 'Always allow this');
    expect(words(page.querySelector('.app .index')!)).not.toContain(ASKS[0].name);
    press(page, 'Today');
    expect(headline(page)).toBe('Two things need you.');
    for (const ask of ASKS.slice(1)) press(page, `${ask.answers[1].say}: ${ask.name}`);
    expect(tab('inbox').hasAttribute('data-waiting')).toBe(false);
    press(page, 'Inbox');
    expect(words(page.querySelector('.app .index')!)).not.toContain('Waiting on you');
  });

  test('every row opens a page of its own', () => {
    for (const view of Object.values(viewsFor(every(true)))) {
      press(page, view.name);
      const names = view.groups.flatMap((group) => group.rows.map((row) => row.name));
      const rows = () => [...page.querySelectorAll<HTMLElement>('.app .index button')];
      expect(rows().map((row) => words(row.querySelector('b')!))).toEqual(names);
      const seen = rows().map((_, i) => {
        act(() => rows()[i].click());
        expect(rows()[i].getAttribute('aria-current')).toBe('true');
        return headline(page);
      });
      expect(new Set(seen).size).toBe(names.length);
    }
  });
});

describe('the day', () => {
  test('the clock runs from ten past nine to a quarter to eight', () => {
    expect([day.clockAt(0), day.clockAt(0.5), day.clockAt(1)]).toEqual(['09:10', '14:28', '19:45']);
  });

  test('it plays at the same speed at 60 and 120 Hz, waits, and starts again unless nobody is there', () => {
    const play = (hz: number, ms: number, idle = false) => {
      let clock: day.Clock = { t: day.FIRST, playing: true, rested: 0 };
      for (let i = 0; i < (ms * hz) / 1000; i++) clock = day.advance(clock, 1000 / hz, idle);
      return clock.t;
    };
    expect(play(120, 9000)).toBeCloseTo(play(60, 9000), 8);
    expect(play(60, 26000)).toBe(1);
    expect(play(60, 33000)).toBeLessThan(0.2);
    expect(play(60, 90000, true)).toBe(1);
    expect(day.advance({ t: 0.4, playing: false, rested: 0 }, 500, false).t).toBe(0.4);
  });

  test.each([false, true])('dragging the sun and drawing it agree (phone: %s)', (phone) => {
    for (const t of [0, 0.2, 0.55, 1]) {
      const [x, y] = day.sunAt(t, phone);
      expect(day.timeAt(x, phone)).toBeCloseTo(t);
      expect(y).toBeGreaterThan(0);
      expect(y).toBeLessThan(0.55);
    }
    expect([day.timeAt(-1, phone), day.timeAt(2, phone)]).toEqual([0, 1]);
  });

  test('everything lands after it leaves, and says one thing at a time', () => {
    for (const { lands, talk } of day.SLOTS) {
      expect(day.flightAt(lands, lands)).toBe(1);
      expect(day.hasLeft(lands, lands - 0.03)).toBe(false);
      expect(lands).toBeGreaterThan(day.TALKS[talk].from);
    }
    expect(day.CUTS).toEqual([...day.CUTS].sort((a, b) => a - b));
    for (let i = 0; i < day.CUTS.length; i++) expect(day.cutAt(day.CUTS[i])).toBe(i);
    expect(day.latest(day.CAPTIONS, 0.36).text).toBe('Codex opens. It has already read them.');
    for (const { text, from, to } of day.TYPED) {
      expect(day.lettersAt(text.length, from, to, from)).toBe(0);
      expect(day.lettersAt(text.length, from, to, to)).toBe(text.length);
    }
  });
});

describe('press and hold', () => {
  const screen = { width: 1440, height: 900, dive: 0, whole: false, tag: 160 };
  /** Run it at a frame rate until `ms` have passed or it opens. Answers when it opened. */
  const run = (motion: ReturnType<typeof heroMotion>, hz: number, ms: number, from = 5000) => {
    for (let t = 0; t <= ms; t += 1000 / hz) {
      const { open } = motion.step({ ...screen, now: from + t, dt: 1000 / hz, time: 0 });
      if (open) return t;
    }
    return null;
  };

  test.each([60, 120])('it opens after a hold of about 1.15 s at %i Hz', (hz) => {
    const motion = heroMotion();
    motion.begin(0);
    motion.hold();
    const opened = run(motion, hz, 3000)!;
    expect(opened).toBeGreaterThan(1100);
    expect(opened).toBeLessThan(1200);
    expect(DIVE).toBe(1500);
  });

  test('letting go early takes it back, and a click or Enter opens it by itself', () => {
    const motion = heroMotion();
    motion.begin(0);
    motion.hold();
    expect(run(motion, 60, 700)).toBeNull();
    motion.letGo();
    motion.click(false);
    expect(run(motion, 60, 2000, 6000)).toBeNull();
    // The start of a click is a very short hold.
    motion.hold();
    run(motion, 60, 90, 9000);
    motion.letGo();
    motion.click(false);
    expect(run(motion, 60, 2000, 9100)).not.toBeNull();
    // From the keyboard it does not matter how long the key was down.
    const keys = heroMotion();
    keys.begin(0);
    keys.click(true);
    expect(run(keys, 60, 2000)).not.toBeNull();
  });

  test('still holding after it has opened does not open it a second time', () => {
    for (const longer of [100, 600, 4000]) {
      const motion = heroMotion();
      motion.begin(0);
      motion.hold();
      expect(run(motion, 60, 1300)).not.toBeNull();
      run(motion, 60, longer, 7000);
      motion.letGo();
      motion.click(false);
      expect(run(motion, 60, 3000, 12000)).toBeNull();
      // The next click is a new one.
      motion.hold();
      motion.letGo();
      motion.click(false);
      expect(run(motion, 60, 2000, 16000)).not.toBeNull();
    }
  });

  test('a press while the last one is still letting go counts as a new one', () => {
    for (const before of [1300, 700]) {
      const motion = heroMotion();
      motion.begin(0);
      motion.hold();
      run(motion, 60, before);
      motion.letGo();
      run(motion, 60, 50, 7000);
      // By a tap, and then by holding.
      motion.hold();
      motion.letGo();
      motion.click(false);
      expect(run(motion, 60, 2000, 8000)).not.toBeNull();
      motion.hold();
      expect(run(motion, 60, 2000, 11000)).toBeGreaterThan(1100);
    }
  });

  test('it comes together once its first frame has been seen, and is there at once with a still picture', () => {
    const motion = heroMotion();
    const step = (now: number) => motion.step({ ...screen, now, dt: 16, time: 0 });
    expect(step(1000).pose.reveal).toBe(0);
    motion.begin(1000);
    expect(step(1100).pose.reveal).toBeGreaterThan(0);
    expect(step(1100).arrived).toBe(false);
    expect(step(3400).pose.reveal).toBe(1);
    expect(step(3400).moving).toBe(false);
    expect(heroMotion().step({ ...screen, now: 0, dt: 16, time: 0, whole: true }).pose.reveal).toBe(1);
  });
});

describe('the other sums', () => {
  test('the people fit on the sheet', () => {
    for (const [width, height, phone] of [
      [1440, 940, false],
      [1920, 940, false],
      [390, 1000, true],
      [834, 940, true],
    ] as const)
      for (const [team, share] of [
        [0, 0],
        [1, 0],
        [0, 1],
      ]) {
        const { zoom, middle } = crowd(width, height, team, share, phone);
        expect(middle[1] - 97 * zoom).toBeGreaterThan(0);
        expect(middle[1]).toBeLessThan(height - 90);
        expect(middle[0]).toBeGreaterThan(width * 0.4);
      }
  });

  test('the arrow keys go round a set of choices, and Home and End to its ends', () => {
    expect(nextOf('ArrowRight', 4, 5)).toBe(0);
    expect(nextOf('ArrowLeft', 0, 5)).toBe(4);
    expect(nextOf('ArrowDown', 1, 5)).toBe(2);
    expect(nextOf('ArrowUp', 1, 5)).toBe(0);
    expect(nextOf('Home', 3, 5)).toBe(0);
    expect(nextOf('End', 1, 5)).toBe(4);
    expect(nextOf('a', 1, 5)).toBeNull();
  });

  test('every end of a try says what happened', () => {
    for (const ai of AIS)
      for (const rule of RULES) {
        for (const step of ['asking', 'allowed', 'once', 'always', 'blocked', 'refused'] as const) {
          const said = outcome(ai, rule, step)!;
          expect(said.text).toContain(ai);
          if (step !== 'blocked' && step !== 'refused') expect(said.text).toContain(rule.thing);
        }
        expect(outcome(ai, rule, 'coming')).toBeNull();
      }
    expect(LEVELS.map(({ value }) => arrival(value))).toEqual(['allowed', 'asking', 'blocked']);
  });

  test('the permissions on the page have the names and defaults they have in the product (docs/remote-mcp.md)', () => {
    const guide = readFileSync(path.join(HUB, '../docs/remote-mcp.md'), 'utf8');
    expect(guide).toContain('**Allow** makes the change. **Ask me** waits for your answer. **Off** refuses it');
    const label = Object.fromEntries(LEVELS.map(({ value, label }) => [value, label]));
    for (const { name, start } of RULES)
      expect(guide).toMatch(new RegExp(`^\\| ${name} \\|.*\\| ${label[start]} \\|$`, 'm'));
    expect(RULES[DELETING].start).toBe('ask');
  });

  test('every ridge of the mark holds one memory', () => {
    expect(FACTS.map((f) => f.ridge).sort((a, b) => a - b)).toEqual(
      Array.from({ length: MARK.ridges.length + 1 }, (_, i) => i),
    );
    expect(FACTS.filter((f) => f.you)).toHaveLength(1);
    for (const { d } of FACTS) expect(d).toMatch(/^M[\d. -]+Q/);
  });
});

describe('the theme and choice controls', () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    await act(async () => root.render(h(Landing, { live: every(true) })));
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  const press = (element: Element, key: string) =>
    act(async () => void element.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })));

  test('each set is one stop in the Tab order, and an arrow picks the next one', async () => {
    const sets = [...host.querySelectorAll('[role="radiogroup"], [role="tablist"]')];
    expect(sets.length).toBeGreaterThan(8);
    for (const set of sets) {
      const options = [...set.querySelectorAll<HTMLElement>('[role="radio"], [role="tab"]')];
      expect(
        options.filter((o) => o.tabIndex === 0),
        set.getAttribute('aria-label')!,
      ).toHaveLength(1);
    }
    const themes = host.querySelector('.swatches')!;
    const first = themes.querySelector<HTMLElement>('[aria-checked="true"]')!;
    first.focus();
    await press(first, 'ArrowRight');
    expect(host.querySelector('.landing')!.getAttribute('data-theme')).toBe('paper');
    expect(document.activeElement).toBe(themes.querySelector('[aria-checked="true"]'));
  });

  test("the browser's own edges follow the theme, and are put back on the way out", async () => {
    const before = document.documentElement.style.background;
    const rose = [...host.querySelectorAll<HTMLElement>('.swatches button')].find((b) => b.textContent === 'Rose')!;
    await act(async () => rose.click());
    expect(document.documentElement.style.background).toBe(THEMES.rose.night);
    await act(async () => root.render(null));
    expect(document.documentElement.style.background).not.toBe(THEMES.rose.night);
    expect(before).toBeDefined();
  });
});

describe('the finished HTML', () => {
  const source = readFileSync(path.join(HUB, 'home.html'), 'utf8');

  test('it says who it is to a crawler and a link preview, and has no inline script', () => {
    for (const [name, text] of [
      ['og:url', 'https://os.krnl.studio/'],
      ['og:image', 'https://os.krnl.studio/og.jpg'],
      ['og:title', 'KRNL OS. The centre of all your work.'],
      ['twitter:card', 'summary_large_image'],
    ])
      expect(source).toMatch(new RegExp(`(?:property|name)="${name}" content="${text.replace(/[.?]/g, '\\$&')}"`));
    expect(source).toContain('<link rel="canonical" href="https://os.krnl.studio/" />');
    expect(source.match(/<script(?![^>]*\ssrc=)[^>]*>/)).toBeNull();
    const og = readFileSync(path.join(HUB, 'public/og.jpg'));
    // The size in the picture's own header is the one the page gives.
    const frame = og.findIndex(
      (byte, i) => byte === 0xff && [0xc0, 0xc2].includes(og[i + 1]) && og.readUInt16BE(i + 2) >= 11,
    );
    expect([og.readUInt16BE(frame + 7), og.readUInt16BE(frame + 5)]).toEqual([1200, 630]);
  });

  test('the app shell and the home page tell a link preview the same things', () => {
    const share = (file: string) =>
      [
        ...readFileSync(path.join(HUB, file), 'utf8').matchAll(
          /<meta\s+(?:property|name)="((?:og|twitter):[^"]+|description)"\s+content="([^"]+)"/g,
        ),
      ].map(([, name, text]) => [name, text]);
    expect(share('index.html').length).toBeGreaterThan(12);
    expect(share('index.html')).toEqual(share('home.html'));
  });

  test('a page counts everything it starts with once, and nothing it may load later', () => {
    const chunk = (fileName: string, imports: string[], more = {}) => [
      fileName,
      { type: 'chunk', fileName, imports, ...more },
    ];
    const bundle = Object.fromEntries([
      chunk('home.js', ['react.js', 'page.js'], {
        isEntry: true,
        facadeModuleId: '/hub/home.html',
        dynamicImports: ['later.js'],
      }),
      chunk('react.js', []),
      chunk('page.js', ['react.js', 'home.js']),
      chunk('later.js', []),
      chunk('app.js', [], { isEntry: true, facadeModuleId: '/hub/index.html' }),
    ]);
    expect(startingScripts(bundle as never, 'home.html').map((c) => c.fileName)).toEqual([
      'home.js',
      'react.js',
      'page.js',
    ]);
  });

  test('a swap that finds nothing stops the build', () => {
    expect(swap('<b>one</b>', 'one', () => 'two')).toBe('<b>two</b>');
    expect(() => swap('<b>one</b>', 'three', () => 'two')).toThrow('nothing matched');
    expect(BUDGET.script).toBeLessThanOrEqual(100_000);
  });

  test('the fonts it carries have every letter the page can show', () => {
    // The subset is the printable part of ASCII and these. scripts and docs have the command (landing.css).
    const has = /^[ -~\u00a0\u00b7\u2013\u2014\u2018\u2019\u201c\u201d\u2026\u2212\u2318]*$/;
    const text =
      words(html(every(true))) + JSON.stringify([RULES, FACTS.map((f) => [f.text, f.who, f.when]), day.TALKS]);
    expect([...new Set(text)].filter((c) => !has.test(c))).toEqual([]);
    expect(readdirSync(path.join(HUB, 'src/pages/landing/fonts')).sort()).toEqual([
      'OFL.txt',
      'geist-mono.woff2',
      'geist.woff2',
    ]);
  });
});
