import { afterEach, describe, expect, it, vi } from 'vitest';
import { DRAWINGS, drawingFor } from '../src/print/app/drawings';
import { HALF, coverageField, cutDark, strokeField } from '../src/print/app/field';
import { initial, shapeFor } from '../src/print/app/initial';
import { Shelf } from '../src/print/app/press';
import { spotOf, beside, band, cover, desk, door } from '../src/world/places';
import { ask, onScene, scene, type View } from '../src/world/stage';

describe('what a project’s print is a drawing of', () => {
  it.each([
    ['ClipBubble', 'C'],
    ['vaultOS', 'V'],
    ['  notes ', 'N'],
    ['3D prints', '3'],
    ['#ops', 'O'],
    ['“Quoted”', 'Q'],
    ['!!!', '!'],
    ['élan', 'É'],
    ['e\u0301lan', 'É'],
    ['ßeta', 'S'],
    ['жук', 'Ж'],
    ['ქართული', 'ქ'],
    ['हिन्दी', 'हि'],
    ['مشروع', 'م'],
    ['日本語', '日'],
    ['가나다', '가'],
    ['٣ أشياء', '٣'],
    ['👩🏽‍🚀 Space', '👩🏽‍🚀'],
    ['', ''],
  ])('%s is %s', (name, drawn) => expect(initial(name)).toBe(drawn));

  it('uses a drawing of ours when the name starts with that picture', () => {
    expect(shapeFor('❤️ Health')).toBe('heart');
    expect(shapeFor('💙 Health')).toBe('heart');
    expect(shapeFor('🔑 Keys')).toBe('key');
    expect(shapeFor('📎')).toBe('clip');
    expect(drawingFor('🚗')).toBeUndefined();
    expect(shapeFor('')).toBe('mark');
  });
});

describe('the field a print is drawn from', () => {
  const SIZE = 48;
  it.each(Object.entries(DRAWINGS))('%s is measured everywhere, up to the edge', (_, drawing) => {
    const { data } = strokeField(drawing, SIZE);
    for (const v of data) expect(Number.isFinite(v)).toBe(true);
    const distances = data.filter((_, i) => i % 2 === 0);
    expect(Math.min(...distances)).toBeLessThan(6);
    // Nothing on the sheet is further from a drawing in its middle than the corners are.
    expect(Math.max(...distances)).toBeLessThan(HALF * Math.SQRT2);
  });

  it('measures the distance to a line', () => {
    const { data } = strokeField({ strokes: ['M-100 0L100 0'] }, SIZE);
    const step = (2 * HALF) / SIZE;
    for (const y of [0, 10, 23, 24, 40]) {
      const down = Math.abs((y + 0.5) * step - HALF);
      expect(data[2 * (y * SIZE + 24)]).toBeCloseTo(down, 0);
    }
  });

  it('lights one ridge of the mark and every stroke of the others', () => {
    const lit = (name: keyof typeof DRAWINGS) => {
      const { data } = strokeField(DRAWINGS[name], SIZE);
      return data.filter((_, i) => i % 2).reduce((a, b) => a + b, 0) / (SIZE * SIZE);
    };
    expect(lit('key')).toBe(1);
    expect(lit('mark')).toBeGreaterThan(0);
    expect(lit('mark')).toBeLessThan(0.5);
  });

  it('measures a filled shape from its edge, and fills the outer ring of the sheet', () => {
    const cover = new Float32Array(SIZE * SIZE);
    for (let y = 16; y < 32; y++) for (let x = 16; x < 32; x++) cover[y * SIZE + x] = 1;
    const { data } = coverageField(cover, SIZE);
    const step = (2 * HALF) / SIZE;
    const at = (x: number, y: number) => data[2 * (y * SIZE + x)];
    expect(at(24, 24)).toBe(0);
    expect(at(14, 24)).toBeCloseTo(6 + 2 * step, 3);
    expect(at(0, 24)).toBeCloseTo(6 + 16 * step, 3);
    expect(at(0, 0)).toBeCloseTo(6 + Math.hypot(16, 16) * step, 3);
    expect(at(SIZE - 1, SIZE - 1)).toBeGreaterThan(100);
  });

  it('cuts the dark parts out of a picture, and keeps the light parts of a dark one', () => {
    const pixels = (row: [number, number, number][]) => row.flatMap((c) => [...c, 255]);
    const yellow: [number, number, number] = [255, 204, 0];
    const brown: [number, number, number] = [60, 30, 0];
    const navy: [number, number, number] = [20, 30, 90];
    const white: [number, number, number] = [255, 255, 255];
    expect([...cutDark(pixels([yellow, brown, yellow, yellow]), 4)]).toEqual([1, 0, 1, 1]);
    expect([...cutDark(pixels([navy, navy, white, navy]), 4)]).toEqual([0, 0, 1, 0]);
    // A letter is black, which says nothing about its parts.
    expect([...cutDark(pixels([[0, 0, 0], [0, 0, 0]]), 2)]).toEqual([1, 1]);
  });
});

describe('the shapes on the graphics card', () => {
  it('gives the layer unused for longest to a new shape, never one that is showing', () => {
    const shelf = new Shelf(3);
    expect(['a', 'b', 'c'].map((s) => shelf.layer(s))).toEqual([0, 1, 2]);
    shelf.stale.clear();
    shelf.layer('a');
    expect(shelf.layer('d', ['b', 'c'])).toBe(0);
    expect(shelf.layer('e', ['d'])).toBe(1);
    expect([...shelf.stale]).toEqual([0, 1]);
    expect(shelf.shapes).toEqual(['d', 'e', 'c']);
  });
});

describe('where the print sits', () => {
  const view: View = { width: 1440, height: 900, phone: false, tablet: false, quiet: true, left: 76, right: 1440, hush: 0.8 };
  it('is looked up from the address before the page has loaded', () => {
    expect(spotOf('/w/a/today').place(view)).toEqual(beside()(view));
    expect(spotOf('/w/a/p/b').place).toBe(cover);
    expect(spotOf('/w/a/p/b/').place).toBe(cover);
    for (const page of ['issues', 'issues/7', 'chat/9', 'settings/members']) expect(spotOf(`/w/a/p/b/${page}`).place(view)).toEqual(band(view));
    // On a phone an open issue fills the screen, so there is no band for it.
    const phone = { ...view, width: 390, height: 844, phone: true, quiet: false };
    expect(spotOf('/w/a/p/b/chat/9').place(phone)).toEqual(band(phone));
    expect(spotOf('/w/a/p/b/issues/7').place(phone)).toEqual(desk(phone));
    expect(spotOf('/w/a/settings/general').place).toBe(desk);
    expect(spotOf('/somewhere').place).toBe(desk);
  });
  it('gives every page a sheet, unless its words lie on the ground', () => {
    expect(['/w/a/today', '/w/a/projects'].map((path) => spotOf(path).sheet)).toEqual([false, false]);
    expect(['/w/a/inbox', '/w/a/p/b', '/w/a/p/b/issues', '/somewhere'].map((path) => spotOf(path).sheet)).toEqual([true, true, true, true]);
  });
  it('puts every page on a sheet in a theme without art', () => {
    expect(['/w/a/today', '/w/a/projects', '/w/a/inbox'].map((path) => spotOf(path, true).sheet)).toEqual([true, true, true]);
  });
  it('sinks under the words of a working page, and holds still there', () => {
    expect(desk(view)).toMatchObject({ hush: 0.8 });
    expect(desk(view).living).toBeUndefined();
  });
  it('leaves room for the words on every size', () => {
    const phone = beside(300)({ ...view, width: 390, height: 844, phone: true });
    expect(phone.y).toBeLessThan(300);
    expect(phone.down![1]).toBeLessThan(300);
    // On its side it has room beside the words, and none above them.
    const sideways = { ...view, width: 844, height: 390, phone: true };
    for (const place of [beside(60), door(60), cover]) {
      expect(place(sideways).down).toBeUndefined();
      expect(place(sideways).across![0]).toBeGreaterThan(350);
    }
  });
  it('begins where the column of words on Today ends', () => {
    // What today-page.css makes of `--today-column` and the widest a column gets, from a sidebar of icons and one of words.
    for (const left of [76, 236])
      for (const width of [834, 1024, 1100, 1280, 1365, 1440, 1920]) {
        const tablet = width < 1080;
        const column = left + 44 + Math.min(706, width * (tablet ? 0.55 : 0.58) - left - 44);
        const [gone, whole] = beside()({ ...view, width, tablet, left }).across!;
        expect(gone, `${width}`).toBeGreaterThanOrEqual(Math.floor(column));
        expect(whole - gone).toBeGreaterThan(80);
        // With only the headline there it begins sooner, and a headline ends at 52% of the window.
        const [alone] = beside(0, false)({ ...view, width, tablet, left }).across!;
        expect(alone).toBeLessThanOrEqual(gone);
        expect(alone).toBeGreaterThanOrEqual(Math.min(width * 0.52, left + 750) - 1);
      }
  });
  it('begins where a project’s name ends, on its cover', () => {
    const short = cover({ ...view, room: [500, 900] });
    expect(short.across![0]).toBe(cover(view).across![0]);
    const long = cover({ ...view, room: [800, 900] });
    expect(long.across![0]).toBeGreaterThan(750);
    expect(long.across![1] - long.across![0]).toBeGreaterThan(100);
  });
  it('lies on a band between the name and the tabs, leaning, and never under them', () => {
    const [name, tabs] = [340, 900];
    for (const quiet of [true, false]) {
      const spot = band({ ...view, quiet, room: [name, tabs] });
      const [gone, whole, until, out] = spot.across!;
      expect([gone, out]).toEqual([name, tabs]);
      expect(until! - whole).toBeGreaterThan(200);
      expect(spot.down![1]).toBeLessThan(120);
      expect(spot).toMatchObject({ bright: true, tones: 'own' });
      expect(spot.turn).toBeGreaterThan(0.4);
      // Beside the band it is gone at Quiet, and at Full it has sunk under the words.
      expect(spot).toMatchObject(quiet ? { knock: 1 } : { hush: view.hush });
    }
    // A long name leaves little room, and a phone none: there it lies under both, in tones they can be read on.
    for (const close of [{ room: [700, 960] as const }, { width: 390, height: 844, phone: true }]) {
      const spot = band({ ...view, ...close });
      expect(spot).toMatchObject({ tones: 'under', knock: 1 });
      expect(spot.across).toBeUndefined();
    }
  });
});

describe('the pages’ wishes', () => {
  const open: { drop(): void }[] = [];
  const wish = (s: Parameters<typeof ask>[0]) => {
    const w = ask(s);
    open.push(w);
    return w;
  };
  afterEach(() => open.splice(0).forEach((w) => w.drop()));

  it('takes the newest wish for each thing, and goes back once it is dropped and nothing took its place', async () => {
    const project = { name: 'Games', colour: '#123456' };
    wish({ project, place: desk });
    const page = ask({ place: cover, shape: 'heart' });
    expect(scene()).toEqual({ project, place: cover, shape: 'heart' });
    page.change({ place: cover, project: null });
    expect(scene()).toEqual({ project: null, place: cover });
    page.drop();
    await Promise.resolve();
    expect(scene()).toEqual({ project, place: desk });
  });

  it('lets a page have the last word over the shell, whichever drew first', async () => {
    const page = ask({ place: cover });
    const shell = ask({ place: desk, shape: 'key' }, true);
    expect(scene().place).toBe(cover);
    expect(scene().shape).toBe('key');
    page.drop();
    await Promise.resolve();
    expect(scene().place).toBe(desk);
    shell.drop();
    await Promise.resolve();
    expect(scene().place).toBeUndefined();
  });

  it('only speaks up when something changed', () => {
    const heard = vi.fn();
    const stop = onScene(heard);
    const page = wish({ place: desk });
    expect(heard).toHaveBeenCalledTimes(1);
    ask({ shape: undefined }).drop();
    (page as ReturnType<typeof ask>).change({ place: desk });
    expect(heard).toHaveBeenCalledTimes(1);
    stop();
  });
});
