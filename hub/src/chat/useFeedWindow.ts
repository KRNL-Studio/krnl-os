import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { whenIdle } from '@/lib/idle';

/*
 * A feed that draws only the rows near what you are reading, and never moves them.
 *
 * Its box scrolls from the bottom (chat.css, `column-reverse`), so nothing that loads above can push what is on screen. What
 * lands below would, so the row at the top of the view is held: when the rows under it grow, the box scrolls by the same amount
 * before the browser paints. A row that has not been drawn is taken to be as tall as the usual one, and the empty space that
 * stands for it is exactly that tall. Each row is measured as it is placed. So the sums here and the page always agree.
 */

/** Nearer the end than this, the reader is following the feed. */
const NEAR = 64;
/** What a feed draws before it knows how tall its box is. */
const FIRST = 16;

/** How tall each row is, by its key: as last drawn, or a guess that stays until it is. */
export class Heights {
  private known = new Map<string, number>();
  private guessed = new Set<string>();
  private sum = 0;
  private drawn = 0;

  of(key: string): number {
    const known = this.known.get(key);
    if (known !== undefined) return known;
    const guess = this.drawn ? this.sum / this.drawn : 72;
    this.known.set(key, guess);
    this.guessed.add(key);
    return guess;
  }

  /** Whether that changed anything. */
  set(key: string, height: number): boolean {
    const before = this.of(key);
    if (this.guessed.delete(key)) this.drawn++;
    else this.sum -= before;
    this.sum += height;
    this.known.set(key, height);
    return before !== height;
  }

  /** From `from`, up to but not including `to`. */
  between(keys: readonly string[], from: number, to: number): number {
    let all = 0;
    for (let i = from; i < to; i++) all += this.of(keys[i]);
    return all;
  }
}

/** The rows drawn: `take` of them, after leaving out the `skip` newest. `end` was the newest when this was decided. */
export type View = { skip: number; take: number; end: string | undefined };

/** Which rows a view draws now, as indexes, `to` not included. New messages leave a reader further up where they are. */
export function rangeOf(keys: readonly string[], view: View): { from: number; to: number } {
  const at = view.end === undefined ? -1 : keys.lastIndexOf(view.end);
  const late = at < 0 ? 0 : keys.length - 1 - at;
  const to = Math.max(0, keys.length - (view.skip ? view.skip + late : 0));
  return { from: Math.max(0, to - view.take - (view.skip ? 0 : late)), to };
}

/** A row's index, or the empty space that stands for the rows between two drawn ones. */
export type Part = number | { gap: number; key: string };

/** What to draw, oldest first: the range, any row held outside it, and the spaces between. */
export function partsOf(keys: readonly string[], range: { from: number; to: number }, held: readonly (string | null | undefined)[], heights: Heights): Part[] {
  const drawn = new Set<number>();
  for (let i = range.from; i < range.to; i++) drawn.add(i);
  for (const key of held) if (key) drawn.add(keys.lastIndexOf(key));
  drawn.delete(-1);
  const parts: Part[] = [];
  let next = 0;
  const space = (to: number) => {
    if (to > next) parts.push({ gap: heights.between(keys, next, to), key: `before ${keys[to] ?? 'the end'}` });
  };
  for (const i of [...drawn].sort((a, b) => a - b)) {
    space(i);
    parts.push(i);
    next = i + 1;
  }
  space(keys.length);
  return parts;
}

/** Where things are: the box scrolled `distance` up from its end and `height` tall, with `tail` under the last row. */
export function lookAt(keys: readonly string[], heights: Heights, box: { distance: number; height: number; tail: number }) {
  const { distance, height, tail } = box;
  /** The rows within `room` of the screen. */
  const within = (room: number) => {
    let below = tail;
    let from = keys.length;
    let to = keys.length;
    for (let i = keys.length - 1; i >= 0; i--) {
      const top = below + heights.of(keys[i]);
      if (top <= distance - room) to = i;
      else if (below < distance + height + room) from = i;
      else break;
      below = top;
    }
    return { from: Math.min(from, to), to };
  };
  /**
   * The highest row on the screen, and how much is under it. A fast scroll leaves the rows drawn behind: then it is the highest one
   * that is there to be read. One above it is still a guess, and holding that would move what the reader does see.
   */
  const reading = (drawn: { from: number; to: number }) => {
    let below = tail;
    let there: { key: string; below: number } | null = null;
    for (let i = keys.length - 1; i >= 0; i--) {
      const top = below + heights.of(keys[i]);
      if (top > distance && i >= drawn.from && i < drawn.to) there = { key: keys[i], below };
      if (top >= distance + height || i === 0) return there ?? { key: keys[i], below };
      below = top;
    }
    return null;
  };
  return { within, reading };
}

const covers = (a: { from: number; to: number }, b: { from: number; to: number }) => a.from <= b.from && a.to >= b.to;

/** Whether words in the box are selected: rows that hold them stay, so the selection does. */
function selecting(box: HTMLElement) {
  const s = document.getSelection();
  return !!s && !s.isCollapsed && box.contains(s.anchorNode);
}

export function useFeedWindow({ keys, held, more }: {
  /** Each row's key, oldest first. */
  keys: readonly string[];
  /** Rows drawn wherever the reader is: one being edited, the one with focus. */
  held: readonly (string | null | undefined)[];
  /** Asked for older rows when the reader comes near the oldest here. */
  more?: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [heights] = useState(() => new Heights());
  const [view, setView] = useState<View>(() => ({ skip: 0, take: FIRST, end: keys[keys.length - 1] }));
  /** Set while the reader is up from the end: the newest row when they left it, and whether they are more than a screen away. */
  const [left, setLeft] = useState<{ end: string | undefined; far: boolean } | null>(null);
  const range = rangeOf(keys, view);

  const now = useRef({ keys, range, more });
  /** The row being read, and how far its foot is above the foot of the screen. Null while the reader follows the feed. */
  const reading = useRef<{ key: string; place: number } | null>(null);
  /** Where `settle` last put the box. The browser rounds that, so the exact place stays the one remembered until the reader scrolls. */
  const put = useRef(0);
  const tail = useRef(0);
  /** The elements of the rows drawn. */
  const rows = useRef(new Set<HTMLElement>());
  /** The first frame has only what is on screen, so a channel opens at once. The rows just past it follow. */
  const opened = useRef(false);

  /** Draw what is near the screen, and remember what is being read. `drawNow` is for a scroll that has already left the drawn rows. */
  const look = useCallback((drawNow?: boolean) => {
    const el = box.current;
    const { keys, range, more } = now.current;
    if (!el?.clientHeight || !keys.length) return;
    const height = el.clientHeight;
    const distance = Math.max(0, -el.scrollTop);
    const at = lookAt(keys, heights, { distance, height, tail: tail.current });
    const following = distance < NEAR;
    if (following) reading.current = null;
    else if (!reading.current || el.scrollTop !== put.current) {
      const read = at.reading(range);
      reading.current = read && { key: read.key, place: read.below - distance };
      put.current = el.scrollTop;
    }
    const end = keys[keys.length - 1];
    const far = distance > height;
    setLeft((was) => (following ? null : was && was.far === far ? was : { end: was ? was.end : end, far }));
    if (!covers(range, at.within(opened.current || distance ? height / 2 : 0))) {
      const next = at.within(height * 1.25);
      if (selecting(el)) {
        next.from = Math.min(next.from, range.from);
        next.to = Math.max(next.to, range.to);
      }
      const draw = () => setView({ skip: keys.length - next.to, take: next.to - next.from, end });
      if (drawNow && !covers(range, at.within(0))) flushSync(draw);
      else draw();
    }
    if (el.scrollHeight - distance - height < height * 2) more?.();
  }, [heights]);

  /** After anything has changed size or place: put the row being read back where it was. */
  const settle = useCallback(() => {
    const el = box.current;
    const { keys } = now.current;
    const was = reading.current;
    const at = was ? keys.lastIndexOf(was.key) : -1;
    if (el && was && at >= 0) {
      // The reader may have scrolled in this very frame, with no event for it yet.
      was.place += el.scrollTop - put.current;
      const wanted = was.place - tail.current - heights.between(keys, at + 1, keys.length);
      if (Math.abs(wanted - el.scrollTop) >= 0.25) el.scrollTop = wanted;
      put.current = el.scrollTop;
    }
    look();
  }, [heights, look]);

  useLayoutEffect(() => {
    const came = keys[keys.length - 1] !== now.current.keys[now.current.keys.length - 1];
    now.current = { keys, range, more };
    for (const el of rows.current) heights.set(el.dataset.row!, el.getBoundingClientRect().height);
    // Someone who follows the feed sees all of a new message, however near the end they were.
    if (came && !reading.current && box.current?.scrollTop) box.current.scrollTop = 0;
    settle();
  });

  useEffect(
    () =>
      whenIdle(() => {
        opened.current = true;
        look();
      }, 200),
    [look],
  );

  const sizes = useRef<ResizeObserver | null>(null);
  /** Goes on every row, with its key in `data-row`, on what stands under the last one, and on the box. */
  const sized = useCallback(
    (el: HTMLElement | null) => {
      if (!el || typeof ResizeObserver === 'undefined') return;
      const observer = (sizes.current ??= new ResizeObserver((entries) => {
        let changed = false;
        for (const { target, borderBoxSize, contentRect } of entries) {
          const height = borderBoxSize?.[0]?.blockSize ?? contentRect.height;
          const key = (target as HTMLElement).dataset.row;
          if (key !== undefined) changed = heights.set(key, height) || changed;
          else if (target === box.current) changed = true;
          else if (tail.current !== height) {
            tail.current = height;
            changed = true;
          }
        }
        if (changed) settle();
      }));
      observer.observe(el);
      if (el.dataset.row !== undefined) rows.current.add(el);
      return () => {
        observer.unobserve(el);
        rows.current.delete(el);
      };
    },
    [heights, settle],
  );
  useLayoutEffect(() => sized(box.current), [sized]);

  /** Go to the newest message. */
  const toEnd = useCallback(() => {
    const el = box.current;
    if (!el) return;
    const { keys } = now.current;
    reading.current = null;
    if (now.current.range.to < keys.length) flushSync(() => setView({ skip: 0, take: FIRST, end: keys[keys.length - 1] }));
    el.scrollTop = 0;
    look();
  }, [look]);

  const missedFrom = left?.end === undefined ? -1 : keys.lastIndexOf(left.end);
  return {
    box,
    sized,
    onScroll: useCallback(() => look(true), [look]),
    parts: partsOf(keys, range, held, heights),
    toEnd,
    /** The reader is up from the end: how far, and how many messages have come since. */
    away: left && { far: left.far, missed: missedFrom < 0 ? 0 : keys.length - 1 - missedFrom },
  };
}
