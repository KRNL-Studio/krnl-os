import { describe, expect, it } from 'vitest';
import { mixed } from '../src/theme/builtins';
import { checkContrast } from '../src/theme/contrast';
import { readTheme, type Theme } from '../src/theme/contract';
import { bare } from '../src/theme/made/photo';
import { fileName, fromElsewhere, fromFile, shareable, toFile } from '../src/theme/made/share';
import { cutOf, SHEET, simplify, standsOut, trace } from '../src/theme/made/trace';
import { isOwn, LIMITS } from '../src/theme/made/own';
import { contours } from '../src/print/app/contour';

const theme: Theme = {
  ...mixed,
  id: 'made-1',
  name: 'Harbour',
  own: { css: 'button { padding: 4px 8px; position: fixed; background: url(https://x.example) }', letters: { words: 'geist', titles: 'serif' } },
};
const file = (value: unknown) => new Blob([typeof value === 'string' ? value : JSON.stringify(value)]);

describe('a theme that is given away', () => {
  it('goes without its maker’s own CSS, and with the plain part of it as rules', () => {
    const sent = shareable(theme);
    expect(sent.own).toEqual({ letters: theme.own!.letters, rules: [{ on: 'button', set: { padding: '4px 8px' } }] });
    expect(JSON.stringify(sent)).not.toContain('example');
    expect(theme.own!.css).toBeTruthy();
    expect(shareable(mixed)).toBe(mixed);
  });
  it('opens on the other side as it was, under an id of its own', async () => {
    const { theme: got, picture } = await fromFile(await toFile(theme, null));
    expect(got).toEqual({ ...shareable(theme), id: got.id, values: { ...theme.values, depth: got.values.depth } });
    expect(got.id).toMatch(/^made-[0-9a-f]{16}$/);
    expect(picture).toBeNull();
  });
  it('has a name a disk takes', () => expect([fileName('  Größe / 2: Night '), fileName('???')]).toEqual(['größe-2-night.krnl.json', 'theme.krnl.json']));
});

describe('a theme from someone else', () => {
  const sent = shareable(theme);
  it.each<[string, unknown, RegExp]>([
    ['nothing', '', /not a KRNL OS theme/],
    ['another file', { a: 1 }, /not a KRNL OS theme/],
    ['a list', '[]', /not a KRNL OS theme/],
    ['null', 'null', /not a KRNL OS theme/],
    ['a newer one', { krnl: 'theme', version: 2, theme: sent }, /newer/],
    ['free CSS', { krnl: 'theme', version: 1, theme }, /does not take/],
    ['a rule that moves things', { krnl: 'theme', version: 1, theme: { ...sent, own: { rules: [{ on: 'a', set: { position: 'fixed' } }] } } }, /does not take/],
    ['a script for a drawing', { krnl: 'theme', version: 1, theme: { ...sent, own: { drawing: { lines: '<svg onload=x>', solid: true } } } }, /does not take/],
    ['a colour that loads', { krnl: 'theme', version: 1, theme: { ...sent, own: { print: { deep: 'url(x)', ink: '#000000', hot: '#000000', figure: '#000000' } } } }, /does not take/],
    ['a name that is markup', { krnl: 'theme', version: 1, theme: { ...sent, name: '<b>x</b>' } }, /does not take/],
    ['a very large one', 'x'.repeat(1_000_001), /too large/],
  ])('is refused when it is %s', async (_, value, why) => expect(fromFile(file(value))).rejects.toThrow(why));
  it('can always be read, whatever its colours were', () => {
    const { page } = mixed.values;
    const hidden = { ...sent, values: { ...sent.values, page: { ...page, text: { ...page.text, fg: page.surfaces.bg, secondary: page.surfaces.bg }, feedback: { ...page.feedback, dangerInk: page.feedback.danger } } } };
    expect(checkContrast(hidden).length).toBeGreaterThan(2);
    expect(checkContrast(fromElsewhere(hidden)!).filter(({ pair }) => !pair.endsWith('line/bg'))).toEqual([]);
  });
  it('from a later app is worn without what this one does not know, and none of that goes on', () => {
    const later = { ...sent, sound: 'https://x.example/a.mp3', own: { ...sent.own, scent: { of: 'rain' } } };
    expect(readTheme(later)?.id).toBe(sent.id);
    expect(fromElsewhere(later)).toEqual(fromElsewhere(sent));
  });
  it('has letters of a usual size', () => {
    const tiny = { ...sent, values: { ...sent.values, type: { ...sent.values.type, body: 8, caption: 8 } } };
    expect(fromElsewhere(tiny)!.values.type.body).toBe(mixed.values.type.body);
  });
  it('has no minus nought in it, which the core would refuse', async () => {
    const text = JSON.stringify({ krnl: 'theme', version: 1, theme: { ...sent, own: { drawing: { lines: [[0, 0, 9, 0, 0, 9]], solid: true } } } });
    const { theme: got } = await fromFile(file(text.replace('[[0,0,9', '[[-0,-0,9')));
    expect(got.own!.drawing).toEqual({ lines: [[0, 0, 9, 0, 0, 9]], solid: true });
  });
  it('goes on without a picture that is not in the file', async () => {
    const picture = { file: '0'.repeat(32), hash: '0'.repeat(64), way: 'dots', strength: 50, blur: 0 };
    for (const data of [undefined, 'AAAA', '%%%', 7]) {
      const got = await fromFile(file({ krnl: 'theme', version: 1, theme: { ...sent, own: { ...sent.own, picture } }, picture: data }));
      expect([got.picture, got.theme.own!.picture]).toEqual([null, undefined]);
    }
  });
});

describe('a picture', () => {
  const part = (kind: number, ...bytes: number[]) => [0xff, kind, 0, bytes.length + 2, ...bytes];
  const [size, scan] = [part(0xc0, 8, 0, 1, 0, 1, 1, 1, 17, 0), [...part(0xda, 1, 1, 0, 0, 63, 0), 1, 2, 0xff, 0, 3, 0xff, 0xd9]];
  it('loses all that is hidden in it', () => {
    const app0 = part(0xe0, 74, 70, 73, 70, 0);
    const secret = new TextEncoder().encode('Exif GPS 28.61 77.20');
    const whole = Uint8Array.from([0xff, 0xd8, ...app0, ...part(0xe1, ...secret), ...part(0xfe, ...secret), ...part(0xed, ...secret), ...size, ...scan, ...secret]);
    expect([...bare(whole)!]).toEqual([0xff, 0xd8, ...app0, ...size, ...scan]);
  });
  it('is nothing when it is broken, or is another kind of file', () => {
    for (const bytes of [[], [0x89, 0x50, 0x4e, 0x47], [0xff, 0xd8], [0xff, 0xd8, ...size], [0xff, 0xd8, 0xff, 0xe1, 0xff, 0xff, 0], [0xff, 0xd8, 0, 0, 0, 0, 0]])
      expect(bare(Uint8Array.from(bytes))).toBeNull();
  });
});

describe('a drawing', () => {
  const paint = (at: (x: number, y: number) => number[]) => Uint8ClampedArray.from({ length: SHEET * SHEET * 4 }, (_, i) => at((i >> 2) % SHEET, Math.floor((i >> 2) / SHEET))[i % 4]);
  const ring = (x: number, y: number) => Math.abs(Math.hypot(x - 100, y - 110) - 50) < 12;
  it.each([
    ['on nothing', (x: number, y: number) => (ring(x, y) ? [200, 30, 30, 255] : [0, 0, 0, 0])],
    ['on paper', (x: number, y: number) => (ring(x, y) ? [30, 30, 30, 255] : [240, 236, 220, 255])],
    ['on black', (x: number, y: number) => (ring(x, y) ? [250, 200, 30, 255] : [10, 10, 12, 255])],
  ])('is found %s, with its hole, in the middle and as large as it may be', (_, at) => {
    const ink = standsOut(paint(at), SHEET);
    const lines = trace(ink, SHEET, cutOf(ink))!;
    expect(lines).toHaveLength(2);
    const xs = lines[0].filter((_, i) => !(i % 2));
    const ys = lines[0].filter((_, i) => i % 2);
    expect([Math.min(...xs) + Math.max(...xs), Math.min(...ys) + Math.max(...ys)].every((n) => Math.abs(n) <= 2)).toBe(true);
    expect(Math.max(...ys)).toBeGreaterThan(80);
    // Its middle is at nought, and the core takes no minus nought.
    expect(isOwn({ drawing: { lines, solid: true } })).toBe(true);
  });
  it('is within what a theme may hold, even from noise', () => {
    let seed = 9;
    const noise = Float32Array.from({ length: SHEET * SHEET }, () => (seed = (seed * 16807) % 2147483647) / 2147483647);
    const lines = trace(noise, SHEET, 0.5)!;
    expect(isOwn({ drawing: { lines, solid: false } })).toBe(true);
    expect(lines.length).toBeLessThanOrEqual(LIMITS.lines);
  });
  it('is nothing on an empty sheet', () => expect(trace(new Float32Array(SHEET * SHEET), SHEET, 0.5)).toBeNull());
  it('keeps its corners when it loses points', () => {
    const square = Array.from({ length: 40 }, (_, i) => [i, 0]).concat(Array.from({ length: 40 }, (_, i) => [40, i]), Array.from({ length: 40 }, (_, i) => [40 - i, 40]), Array.from({ length: 40 }, (_, i) => [0, 40 - i]));
    expect(simplify(square.flat(), 0.5)).toEqual([0, 0, 40, 0, 40, 40, 0, 40]);
  });
});

it('follows an edge all the way round, at the border of a grid too', () => {
  const full = contours(() => 0, 4, 1);
  expect(full).toHaveLength(1);
  expect(full[0].length / 2).toBe(16);
  // Two squares that touch at a corner are two outlines.
  expect(contours((x, y) => (x === y ? 0 : 2), 2, 1)).toHaveLength(2);
});
