import { useEffect, useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react';
import { elementScroll, useVirtualizer, type VirtualItem } from '@tanstack/react-virtual';
import { List } from '@/components/ui/list-row';

/** A row or a group's label. `key` names the thing a row stands for. A label's begins with #. */
export type Line = { key: string; draw: () => ReactNode };

/** Where the list was left, for when it is drawn again. A phone puts what is open over all of it. */
export type Left = { offset: number; sizes: VirtualItem[] };

/** How tall a line is until it has been laid out: a row with one line of words, a group's label, and the label at the top. */
const ROW = 69;
const LABEL = 52;
const FIRST = 32;
/** The least there is over the list: its page's name and the bar above that. */
const ABOVE = 72;

/** The Inbox's list. Only the lines on screen are in the page, each as tall as its words make it. They follow one another there, so
 *  one that is taller than was thought moves the rest without the list being drawn again. */
export function Lines({
  label,
  lines,
  at,
  bring,
  left,
  ahead,
  picking,
}: {
  label: string;
  lines: readonly Line[];
  /** What is open, which stays in view. */
  at?: string;
  /** A line to go to on arrival, once it is here. */
  bring?: string;
  left: RefObject<Left | undefined>;
  /** Draw a few lines past the edge of the screen too. The first draw leaves them out, so the page is there sooner. */
  ahead: boolean;
  /** Something is ticked, here or off the screen. */
  picking: boolean;
}) {
  const list = useRef<HTMLDivElement>(null);
  /** It is where it should be on arrival. A new list is at its top without being told. */
  const placed = useRef(false);
  // The app does not enable React Compiler; Virtual maintains its own measurements.
  // eslint-disable-next-line react-hooks/incompatible-library
  const virtual = useVirtualizer<HTMLElement, HTMLElement>({
    count: lines.length,
    getScrollElement: () => list.current?.closest<HTMLElement>('.index-scroll') ?? null,
    getItemKey: (i) => lines[i].key,
    estimateSize: (i) => (lines[i].key.startsWith('#') ? (i ? LABEL : FIRST) : ROW),
    overscan: ahead ? 3 : 0,
    // The first screen is drawn with the page. The browser says how tall the list and its lines are once it has laid them out. Asking
    // sooner would lay the page out in the middle of drawing it, and then again.
    initialRect: { width: 0, height: window.innerHeight - ABOVE },
    observeElementRect: ({ scrollElement }, tell) => {
      const seen = new ResizeObserver(([{ borderBoxSize: [box] }]) => box.blockSize && tell({ width: box.inlineSize, height: box.blockSize }));
      if (scrollElement) seen.observe(scrollElement);
      return () => seen.disconnect();
    },
    measureElement: (line, entry, { indexFromElement, itemSizeCache, options }) => {
      if (entry) return Math.round(entry.borderBoxSize[0].blockSize);
      const i = indexFromElement(line);
      return itemSizeCache.get(options.getItemKey(i)) ?? options.estimateSize(i);
    },
    initialOffset: () => left.current?.offset ?? 0,
    scrollToFn: (offset, how, instance) => {
      if (offset || placed.current) elementScroll(offset, how, instance);
      placed.current = true;
    },
    initialMeasurementsCache: left.current?.sizes,
  });
  useLayoutEffect(
    () => () => {
      left.current = { offset: virtual.scrollOffset ?? 0, sizes: virtual.takeSnapshot() };
    },
    [virtual, left],
  );
  const placeOf = (key?: string) => lines.findIndex((l) => l.key === key);
  const show = placeOf(at);
  const shown = useRef(at);
  useEffect(() => {
    if (shown.current === at || show < 0) return;
    shown.current = at;
    // The label over a first row comes into view with it.
    virtual.scrollToIndex(show === 1 ? 0 : show, { align: 'auto' });
  }, [at, show, virtual]);
  const goal = placeOf(bring);
  const brought = useRef(false);
  useEffect(() => {
    if (goal < 0 || brought.current) return;
    brought.current = true;
    virtual.scrollToIndex(goal, { align: 'center' });
  }, [goal, virtual]);
  const drawn = virtual.getVirtualItems();
  return (
    <List ref={list} layout="connected" aria-label={label} density="two-line" columns={['var(--inbox-face)']} virtual picking={picking}>
      <div role="rowgroup" className="inbox-lines" style={{ height: virtual.getTotalSize(), paddingTop: drawn[0]?.start ?? 0 }}>
        {drawn.map(({ index, key }) => (
          <div key={key} ref={virtual.measureElement} role="presentation" data-index={index} data-thing={lines[index].key}>
            {lines[index].draw()}
          </div>
        ))}
      </div>
    </List>
  );
}
