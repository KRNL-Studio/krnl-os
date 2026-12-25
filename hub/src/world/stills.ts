import { useEffect, useSyncExternalStore } from 'react';
import type { Colours, Sheet } from '@/print/app/still';
import { homeShape, shapeFor } from '@/print/app/initial';
import { whenIdle, whenSettled } from '@/lib/idle';
import { Recent } from '@/lib/recent';
import { usePrintLevel } from '@/theme/useLook';
import { artOf, type Art, type Theme } from '@/theme/contract';
import { activeTheme, activeWorld, subscribeTheme } from '@/theme/resolver';
import { world } from '@/theme/world';

/* A project's drawing in its own colours, as a picture. The small ones stand beside its name, and are kept for the next visit, so a
   sidebar full of them is there in the first frame. The large ones shown last are kept while the app is open. Each is drawn
   a strip at a time, between other things. */

const STORE = 'atlas.prints.v1';
/** Pixels across. The largest place for a small one is 40 CSS pixels, at two device pixels each. */
const SIZE = 80;
/** As many small ones as are kept between visits. More are drawn again when they are needed. */
const KEPT = 40;
/** How much all of them may come to in memory. */
const MOST = 6 * 1024 * 1024;
const small: Sheet = { width: SIZE, height: SIZE, center: [SIZE / 2, SIZE / 2], zoom: SIZE / 194, spread: SIZE * 1.08, cell: SIZE / 27 };
/** The drawing stands to the right of a poster, so there is room for a name on its left. */
const poster: Sheet = { width: 460, height: 300, center: [322, 150], zoom: 1.12, spread: 210, cell: 6 };
/** A picture among the settings is drawn half as large again as it is shown, on this screen: much larger, and its dots run together. */
function picture(sheet: Sheet, across: number, cell: number): Sheet {
  const ratio = Math.min(3, globalThis.devicePixelRatio ?? 1);
  const k = (across * ratio) / sheet.width;
  return {
    width: Math.round(sheet.width * k),
    height: Math.round(sheet.height * k),
    center: [sheet.center[0] * k, sheet.center[1] * k],
    zoom: sheet.zoom * k,
    spread: sheet.spread * k,
    cell: cell * ratio,
  };
}
/** A theme's own print, as wide as it is. */
const themed = picture({ width: 248, height: 200, center: [124, 100], zoom: 1.02, spread: 230, cell: 7 }, 150, 4.2);
/** The app in small: Quiet has the whole poster, and Full a part of one twice as wide. */
const LEVELS = { quiet: picture(poster, 154, 3.2), full: picture(poster, 308, 4.2) };
/** Rows of pixels painted before the page gets its turn again. */
const STRIP = 40;

type Job = { shape: string; colours: Colours; sheet: Sheet };
const drawn = new Recent(MOST, read());
const wanted = new Map<string, Job>();
const listeners = new Set<() => void>();
let working = false;
/** Ends the wait for the page, while there is one. */
let stopWaiting: (() => void) | undefined;

function read(): [string, string][] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(STORE) ?? '[]');
    return Array.isArray(saved) ? saved.filter((e): e is [string, string] => Array.isArray(e) && typeof e[1] === 'string' && e[1].startsWith('data:image/')) : [];
  } catch {
    return [];
  }
}

function keep() {
  const kept = drawn.list().filter(([, src]) => src.startsWith('data:')).slice(-KEPT);
  if (!kept.length) return;
  try {
    localStorage.setItem(STORE, JSON.stringify(kept));
  } catch {
    /* Without storage they are drawn again on the next visit. */
  }
}

const keyOf = (shape: string, { deep, ink, hot, figure, bg }: Colours, sheet: Sheet) =>
  [shape, bg, deep, ink, hot, figure, ...(sheet === small ? [] : [sheet.width])].join(' ');

/** Nothing is drawn while the page moves, so a frame of a scroll has only the scroll in it. */
const STILL = 150;
let moved = -STILL;
globalThis.addEventListener?.('scroll', () => (moved = performance.now()), { capture: true, passive: true });
const rest = () =>
  new Promise<void>((next) => {
    const look = () => (performance.now() - moved < STILL ? setTimeout(look, STILL) : next());
    whenIdle(look, 200);
  });

async function work() {
  const [{ strips }, { makeField, readyToDraw, TEXELS }] = await Promise.all([import('@/print/app/still'), import('@/print/app/field')]);
  const canvas = document.createElement('canvas');
  // Kept off the graphics card. A canvas puts drawing off until its pixels are read, so one is read after each strip.
  const g = canvas.getContext('2d', { willReadFrequently: true });
  while (g && wanted.size) {
    const [key, { shape, colours, sheet }] = wanted.entries().next().value!;
    await Promise.all([rest(), readyToDraw(shape)]);
    canvas.width = sheet.width;
    canvas.height = sheet.height;
    g.fillStyle = colours.bg;
    g.fillRect(0, 0, sheet.width, sheet.height);
    const field = makeField(shape, TEXELS / 2);
    await rest();
    const painting = strips(g, colours, field, sheet, STRIP);
    while (!painting.next().done) {
      g.getImageData(0, 0, 1, 1);
      await rest();
    }
    if (sheet === small) drawn.set(key, canvas.toDataURL('image/webp', 0.9));
    else {
      const file = await fileOf(canvas);
      drawn.set(key, URL.createObjectURL(file), file.size);
    }
    wanted.delete(key);
    listeners.forEach((fn) => fn());
  }
  working = false;
  keep();
}

/** Made off the main thread, where a poster would take it a frame. */
const fileOf = (canvas: HTMLCanvasElement) =>
  new Promise<Blob>((done, failed) => canvas.toBlob((blob) => (blob ? done(blob) : failed(new Error('No picture'))), 'image/webp', 0.9));

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size) return;
    // Nothing is left to show a print, so none is waited for.
    wanted.clear();
    if (!stopWaiting) return;
    stopWaiting();
    stopWaiting = undefined;
    working = false;
  };
}

function want(key: string, job: Job) {
  wanted.set(key, job);
  if (working) return;
  working = true;
  // The page's own words come before the pictures in the sidebar, and before the code that draws them.
  stopWaiting = whenSettled(() => {
    stopWaiting = undefined;
    void work().catch(() => (working = false));
  });
}

/** A picture's address. Undefined until it has been drawn. A large one no longer wanted before its turn comes is not drawn. */
function usePicture(shape: string, colours: Colours, sheet: Sheet, wants: boolean): string | undefined {
  const key = keyOf(shape, colours, sheet);
  const found = useSyncExternalStore(subscribe, () => drawn.get(key));
  useEffect(() => drawn.show(key), [found, key]);
  useEffect(() => {
    if (found || !wants) return;
    want(key, { shape, colours, sheet });
    // A small print is wanted in several places at once, and costs little.
    if (sheet !== small) return () => void wanted.delete(key);
  }, [found, wants, key, shape, colours, sheet]);
  return found;
}
const usePrint = (colour: string | null) => useSyncExternalStore(subscribeTheme, () => activeWorld(colour).print);
const useHomeShape = () => useSyncExternalStore(subscribeTheme, () => homeShape(activeTheme()));

/** A project's small print. There is none in a theme without art. */
export function useStill(name: string, colour: string): string | undefined {
  const plain = usePrintLevel() === 'off';
  const found = usePicture(shapeFor(name), usePrint(colour), small, !plain);
  return plain ? undefined : found;
}

/** A project's poster, drawn while `near`, or with no project the print of home. */
export function usePoster(project: { name: string; colour: string } | null, near: boolean): string | undefined {
  const home = useHomeShape();
  return usePicture(project ? shapeFor(project.name) : home, usePrint(project?.colour ?? null), poster, near);
}

/** The print of home, for a picture of an art level. */
export const useLevelPicture = (level: Art['print']) => usePicture(useHomeShape(), usePrint(null), LEVELS[level === 'full' ? level : 'quiet'], level !== 'off');

/** The print of a theme that is not on show. */
export const useThemePicture = (theme: Theme) => usePicture(homeShape(theme), world(theme).print, themed, artOf(theme).print !== 'off' && !theme.own?.picture);
