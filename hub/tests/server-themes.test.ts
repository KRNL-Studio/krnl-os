import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { drawPrint, file as print } from '../scripts/server-print';
import { boundary, generate, registry, sheet } from '../scripts/serverThemes';

test('the server stylesheet and native grounds match the shipped themes', () => {
  const { css, json } = generate();
  expect(readFileSync(sheet, 'utf8').split(boundary)[0]).toBe(css);
  expect(css).not.toContain('undefined');
  expect(readFileSync(registry, 'utf8')).toBe(json);
});

test('the print on the server pages is the mark as the app draws it', () => {
  // npx tsx scripts/server-print.ts draws it again.
  expect(readFileSync(print, 'utf8').trim()).toBe(drawPrint().trim());
});

test('the server pages keep their words, their lit button and its focus visible on the ground', async () => {
  const { shipped } = await import('../src/theme/builtins');
  const { serverColours: names } = await import('../src/theme/serverColours');
  const { variables } = await import('../src/theme/variables');
  const { contrast } = await import('../src/theme/contrast');
  const { rgba } = await import('../src/theme/contract');
  for (const theme of shipped.themes) {
    const v = variables(theme);
    const colour = (name: keyof typeof names) => rgba(v['--' + names[name]])!;
    const ratio = (ink: keyof typeof names, ground: keyof typeof names) => contrast(colour(ink), colour(ground));
    for (const ink of ['on', 'on-muted'] as const)
      expect(ratio(ink, 'canvas'), `${theme.id} ${ink}`).toBeGreaterThanOrEqual(4.5);
    expect(ratio('on-lit', 'lit'), `${theme.id} button`).toBeGreaterThanOrEqual(4.5);
    // The lit full stop is large, and the focus ring is a line.
    expect(ratio('pop', 'canvas'), `${theme.id} pop`).toBeGreaterThanOrEqual(3);
  }
});

test('the shared sheet keeps text and focus visible on the card and the frame', async () => {
  const { shipped } = await import('../src/theme/builtins');
  const { contrast } = await import('../src/theme/contrast');
  const { rgba } = await import('../src/theme/contract');
  const { variables } = await import('../src/theme/variables');
  for (const theme of shipped.themes) {
    const v = variables(theme);
    // A light sheet on a dark frame keeps all its words on the card.
    const dark = (ground: string) => contrast(rgba(v[ground])!, [255, 255, 255, 1]) > 4.5;
    const grounds = dark('--sidebar') === dark('--card') ? ['--card', '--sidebar'] : ['--card'];
    for (const ground of grounds) {
      const ratio = (ink: string) => contrast(rgba(v[ink])!, rgba(v[ground])!);
      expect(ratio('--ring')).toBeGreaterThanOrEqual(3);
      for (const ink of ['--foreground', '--muted-foreground', '--danger-fg']) {
        expect(ratio(ink)).toBeGreaterThanOrEqual(4.5);
      }
    }
  }
});
