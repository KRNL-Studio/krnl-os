import { useEffect, useState, useSyncExternalStore } from 'react';
import type { LibraryItem } from '../../shared/api';
import { whenIdle } from '@/lib/idle';
import { Recent } from '@/lib/recent';
import { activeTheme, subscribeTheme } from '@/theme/resolver';
import { usePrintLevel } from '@/theme/useLook';
import { HIGH, blocksOf, paint, type Block } from './picture';

/* The library's pictures as images. Each is drawn once, when the machine is idle, and kept: the last hundred or so in memory while the
   app is open, and fewer on this device, so the first screen has them in its first frame. A picture is known by what it shows and its
   colours, so typing at the end of a long page draws nothing again. */

const STORE = 'atlas.pictures.v1';
/** Pixels across, for a card of about 280 CSS pixels at two device pixels each. */
const WIDTH = 560;
const KEPT = 48;
/** One is about 80 KB. */
const REMEMBERED = 8 * 1024 * 1024;

type Colours = { ink: string; act: string };
/** `by` is how many cards wait for it: docs that look alike share one picture. */
type Job = { blocks: readonly Block[]; colours: Colours; plain: boolean; by: number };

const drawn = new Recent(REMEMBERED, read());
const wanted = new Map<string, Job>();
const listeners = new Set<() => void>();
let working = false;

function read(): [string, string][] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(STORE) ?? '[]');
    return Array.isArray(saved)
      ? saved.filter((e): e is [string, string] => Array.isArray(e) && typeof e[1] === 'string' && e[1].startsWith('data:image/'))
      : [];
  } catch {
    return [];
  }
}

function keep() {
  try {
    localStorage.setItem(STORE, JSON.stringify(drawn.list().slice(-KEPT)));
  } catch {
    /* Without storage they are drawn again on the next visit. */
  }
}

/** A short name for what a picture shows (FNV-1a, twice). */
function digest(text: string) {
  let a = 0x811c9dc5;
  let b = 0x1000193;
  for (let i = 0; i < text.length; i++) {
    a = Math.imul(a ^ text.charCodeAt(i), 0x01000193);
    b = Math.imul(b ^ text.charCodeAt(i), 0x85ebca6b);
  }
  return (a >>> 0).toString(36) + (b >>> 0).toString(36);
}

const rest = () => new Promise<void>((next) => void whenIdle(next, 300));

/** The drawing as an image address. The browser packs it off the page's own thread, where `toDataURL` held the page still. */
const packed = (canvas: HTMLCanvasElement) =>
  new Promise<string>((done, fail) =>
    canvas.toBlob(
      (blob) => {
        if (!blob) return fail(new Error('No picture'));
        const reader = new FileReader();
        reader.onload = () => done(reader.result as string);
        reader.onerror = () => fail(new Error('No picture'));
        reader.readAsDataURL(blob);
      },
      'image/webp',
      0.86,
    ),
  );

async function work() {
  working = true;
  const canvas = document.createElement('canvas');
  canvas.width = WIDTH;
  canvas.height = Math.round((WIDTH * HIGH) / 100);
  const g = canvas.getContext('2d');
  while (g && wanted.size) {
    await rest();
    // The one asked for last is the one on screen now.
    const next = [...wanted].pop();
    if (!next) break;
    const [key, { blocks, colours, plain }] = next;
    g.setTransform(1, 0, 0, 1, 0, 0);
    paint(g, blocks, colours, plain);
    drawn.set(key, await packed(canvas));
    wanted.delete(key);
    listeners.forEach((fn) => fn());
  }
  working = false;
  if (g) whenIdle(keep);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  const stop = subscribeTheme(listener);
  return () => {
    listeners.delete(listener);
    stop();
  };
}

const coloursNow = (): Colours => {
  const { text, actions } = activeTheme().values.page;
  return { ink: text.fg, act: actions.attention };
};

/** The picture of some blocks, as an image address. Undefined until it is drawn. `fresh` says it arrived after the card did. */
export function usePictureOf(name: string | undefined, blocks: () => readonly Block[] | undefined) {
  const plain = usePrintLevel() === 'off';
  const key = useSyncExternalStore(subscribeTheme, () => {
    if (name === undefined) return '';
    const { ink, act } = coloursNow();
    return [name, ink, act, plain ? 'bars' : 'dots'].join(' ');
  });
  const src = useSyncExternalStore(subscribe, () => (key ? drawn.get(key) : undefined));
  const [atOnce] = useState(!!src);
  useEffect(() => drawn.show(key), [src, key]);
  useEffect(() => {
    if (src || !key) return;
    const found = blocks();
    if (!found) return;
    const job = wanted.get(key) ?? { blocks: found, colours: coloursNow(), plain, by: 0 };
    job.by++;
    // Taken out first, so it goes to the end, where its turn is next.
    wanted.delete(key);
    wanted.set(key, job);
    if (!working) void work().catch(() => (working = false));
    // A card scrolled past before its turn does not need its picture, unless another one waits for the same.
    return () => {
      if (--job.by === 0 && wanted.get(key) === job) wanted.delete(key);
    };
    // The key names the blocks, so they are not asked for again while it stands.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src, key]);
  return { src, fresh: !atOnce };
}

const names = new WeakMap<LibraryItem, string | undefined>();
function nameOf(item: LibraryItem) {
  if (!names.has(item)) {
    const inside = item.kind === 'file' || item.kind === 'app' ? undefined : JSON.stringify([item.kind, item.kind === 'page' ? item.title.length : 0, item.shape]);
    names.set(item, inside && digest(inside));
  }
  return names.get(item);
}

export const usePicture = (item: LibraryItem) => usePictureOf(nameOf(item), () => blocksOf(item));
