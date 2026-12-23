import { rgba, type Surface, type Theme } from './contract';

export type Rgba = [number, number, number, number];

export function over([r, g, b, a]: Rgba, ground: Rgba): Rgba {
  return [r * a + ground[0] * (1 - a), g * a + ground[1] * (1 - a), b * a + ground[2] * (1 - a), 1];
}
function channel(c: number) {
  const s = c / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}
/** How much light a colour gives, from 0 to 1. */
export function luminance([r, g, b]: Rgba) {
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}
const ratio = (x: number, y: number) => (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
export const contrast = (a: Rgba, b: Rgba) => ratio(luminance(a), luminance(b));
/** The contrast of `ink` when a share of it is gone and the paper shows through, as from a printer running dry. */
export function wornContrast(ink: Rgba, paper: Rgba, share: number) {
  const ground = luminance(paper);
  return ratio(luminance(ink) * (1 - share) + ground * share, ground);
}

type Failure = { pair: string; ratio: number; minimum: number };

// Check the actual role pairs from the design system, including the lift on a filled row.
// An icon uses faint ink. Words on that row use at least muted ink.
export function checkContrast(input: Theme | Surface): Failure[] {
  if ('values' in input) {
    return (['frame', 'page'] as const).flatMap((region) =>
      checkSurface(input.values[region]).map((f) => ({
        ...f,
        pair: region + '.' + f.pair,
      })),
    );
  }
  return checkSurface(input);
}

function checkSurface(input: Surface): Failure[] {
  const { surfaces, text, controls, actions, feedback, data } = input;
  const todo = actions.strong;
  const { bg } = surfaces;
  const failures: Failure[] = [];
  const check = (pair: string, ink: string, fill = bg, minimum = 4.5, base = bg) => {
    const ground = over(rgba(fill)!, rgba(base)!);
    const ratio = contrast(over(rgba(ink)!, ground), ground);
    if (ratio < minimum) failures.push({ pair, ratio, minimum });
  };
  for (const ground of ['bg', 'card', 'raised', 'floating', 'soft'] as const) {
    const fill = surfaces[ground];
    for (const role of ['fg', 'secondary', 'muted'] as const) check(role + '/' + ground, text[role], fill);
    check('icon/' + ground, text.faint, fill, 3);
    check('display/' + ground, text.fg, fill, 3);
    check('focus/' + ground, controls.focus, fill, 3);
    check('accent/' + ground, actions.accent, fill);
    check('accentHover/' + ground, actions.accentHover, fill);
    check('todo/' + ground, todo, fill);
    for (const role of ['category1', 'category2', 'category3'] as const)
      check(role + 'Ink/' + ground, data[`${role}Ink`], fill);
    for (const state of ['hover', 'selected', 'pressed'] as const) {
      for (const role of ['fg', 'secondary'] as const)
        check(role + '/' + state + '/' + ground, text[role], controls[state], 4.5, fill);
    }
    if (ground !== 'soft') {
      for (const role of ['danger', 'positive', 'warning', 'info', 'review'] as const)
        check(role + 'Ink/' + ground, feedback[`${role}Ink`], fill);
    }
  }
  // Keep the historical text check for any remaining faint words on the base.
  check('faint/bg', text.faint);
  check('fg/highlight', text.fg, surfaces.highlight);
  check('secondary/highlight', text.secondary, surfaces.highlight);
  check('fg/selection', text.fg, text.selection);
  check('inverted/attention', text.inverted, actions.attention);
  check('bg/fg', bg, text.fg);
  check('bg/strong', bg, actions.strong);
  check('accent/accentSoft', actions.accent, actions.accentSoft);
  check('accentInk/accentSoft', actions.accentInk, actions.accentSoft);
  check('accentInk/highlight', actions.accentInk, surfaces.highlight);
  check('accentInk/accentTint', actions.accentInk, actions.accentTint);
  check('secondary/subtle', text.secondary, controls.subtle);
  check('focus/subtle', controls.focus, controls.subtle);
  check('todo/divider', todo, controls.divider);
  check('fg/warning', text.fg, feedback.warning);
  for (const role of ['danger', 'positive', 'warning', 'info', 'review'] as const)
    check(role + 'Ink/' + role, feedback[`${role}Ink`], feedback[role]);
  for (const role of ['category1', 'category2', 'category3'] as const)
    check(role + 'Ink/' + role, data[`${role}Ink`], data[role]);
  for (const role of ['line', 'border', 'input'] as const) check(role + '/bg', controls[role], bg, 3);
  return failures;
}
