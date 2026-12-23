import type { ReactNode } from 'react';
import { ListRow } from '@/components/ui/list-row';
import { cn } from '@/lib/utils';
import { useSpaceName } from '@/spaces/name';

export type OneRow = {
  /** It is open beside the list. */
  active?: boolean;
  /** Where the list was left, and where the keyboard is. */
  current?: boolean;
  onOpen: () => void;
};

let pen: CanvasRenderingContext2D | null | undefined;

/** The room a cut text leaves after its dots: less than the letter that did not fit. */
function roomAfterDots(el: Element) {
  const text = el.firstChild;
  if (!(text instanceof Text) || el.scrollWidth <= el.clientWidth) return 0;
  pen ??= document.createElement('canvas').getContext('2d');
  if (!pen) return 0;
  pen.font = getComputedStyle(el).font;
  const words = document.createRange();
  words.setStart(text, 0);
  const upTo = (letters: number) => {
    words.setEnd(text, letters);
    return words.getBoundingClientRect().width;
  };
  const room = el.getBoundingClientRect().width - pen.measureText('…').width;
  let fits = 0;
  for (let end = text.length; fits < end; ) {
    const middle = Math.ceil((fits + end) / 2);
    if (upTo(middle) <= room) fits = middle;
    else end = middle - 1;
  }
  return Math.max(0, room - upTo(fits));
}

/** Moves what follows a cut text up against its dots. It is told as the page is laid out, so asking how wide things are costs little. */
function closeUp(line: HTMLElement) {
  const parts = [...line.children] as HTMLElement[];
  const watch = new ResizeObserver(() => {
    const spare = parts.map(roomAfterDots);
    let by = 0;
    parts.forEach((part, i) => {
      part.style.translate = by ? `${-by}px` : '';
      by += spare[i];
    });
  });
  watch.observe(line);
  // The time is as wide as its letters, so it tells of a new font.
  watch.observe(parts[parts.length - 1]);
  return () => watch.disconnect();
}

/** A row's second line. A long place and a long space share the room, and a short one is never cut. When it came stays. */
export function Placed({ place, time }: { place?: string; time?: string }) {
  const space = useSpaceName();
  if (!place && !space) return time && time.charAt(0).toUpperCase() + time.slice(1);
  return (
    <span
      // Another name is another line, to be measured afresh.
      key={`${place} ${space}`}
      ref={closeUp}
      className={cn(
        'grid justify-start',
        place && space ? 'grid-cols-[minmax(0,max-content)_auto_minmax(0,max-content)_auto]' : 'grid-cols-[minmax(0,max-content)_auto]',
      )}
    >
      {place && <span className="truncate">{place}</span>}
      {place && space && <span className="whitespace-pre"> in </span>}
      {space && <span className="truncate">{space}</span>}
      {time && <span className="whitespace-pre">, {time}</span>}
    </span>
  );
}

/** A row that is not a notice: an AI that asks first, a run someone asks for, or a hand-off. */
export function PlainRow({ title, small, face, waiting, ...p }: OneRow & { title: string; small: ReactNode; face: ReactNode; waiting?: boolean }) {
  return (
    <ListRow
      // A row that waits is a question about what may be done, so no theme touches it beyond its colours.
      guard={waiting}
      className={cn('inbox-row', waiting ? 'inbox-waiting' : 'inbox-note')}
      title={title}
      lead={[face]}
      secondary={small}
      waiting={waiting}
      {...p}
    />
  );
}
