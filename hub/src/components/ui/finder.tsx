import { memo, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Dialog as DialogPrimitive } from '@base-ui/react/dialog';
import { ShortcutKeys } from '@/components/Hint';
import { useIsMobile } from '@/hooks/use-mobile';
import { composing, modifierShortcut } from '@/lib/keys';
import type { ShortcutId } from '@/lib/shortcuts';
import { MAIN_ID, focusMain } from '@/shell/skipTarget';
import './finder.css';

/* One field over one list: find a thing by typing, or go down the rows with the arrows. The field keeps the focus the whole time and
   says which row is the current one. Only the rows near the window are drawn, so a long list opens as fast as a short one. */

export type FinderRow = {
  id: string;
  label: string;
  /** What it is, or where, at the end of the row. */
  note?: string;
  /** Its keys, in the note's place where there is a keyboard. */
  keys?: ShortcutId;
  icon: ReactNode;
  /** It is the one in use. */
  checked?: boolean;
  /** Choosing it keeps the window open. */
  stays?: boolean;
  /** Why it cannot be used here. It is greyed out, with this in its note's place. */
  why?: string;
  run: () => void;
};

/** Rows drawn at first, and with every step nearer the end: a little more than the window shows. On a phone the window is the screen. */
const STEP = 10;
const PHONE_STEP = 24;
const NONE: readonly FinderRow[] = [];

export function FinderDialog({
  open,
  onOpenChange,
  title,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  children: ReactNode;
}) {
  const from = useRef('');
  useLayoutEffect(() => {
    if (open) from.current = window.location.pathname;
  }, [open]);
  // Back to where the keys were, or into the page they went to: not to a sidebar that would open over it.
  const landing = () => {
    // A row can open a window of its own, which has the keys by now. Given back to the page behind it, Enter could send what is there.
    if (document.activeElement?.closest('[role="dialog"]:not(.finder), [role="alertdialog"]')) return false;
    if (window.location.pathname === from.current || !document.getElementById(MAIN_ID)) return true;
    // The page itself. Handed over as an element, the dialog takes its first button, which can go as the page loads.
    queueMicrotask(() => focusMain());
    return false;
  };
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Backdrop className="finder-scrim" />
        <DialogPrimitive.Popup data-slot="finder" data-surface="page" className="finder" initialFocus={field} finalFocus={landing}>
          <DialogPrimitive.Title className="sr-only">{title}</DialogPrimitive.Title>
          {children}
        </DialogPrimitive.Popup>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

/** On touch too: a finder without its keyboard is only half of one. */
const field = () => document.querySelector<HTMLElement>('.finder input');

export function Finder({
  value,
  onValueChange,
  placeholder,
  lead,
  onLeave,
  rows: arrived,
  latest,
  busy = false,
  close,
}: {
  value: string;
  onValueChange: (value: string) => void;
  placeholder: string;
  /** The step it is on, before the field. */
  lead?: string;
  /** Backspace in the empty field. */
  onLeave?: () => void;
  /** Left out while the first ones are on their way. The window has room for them already. */
  rows?: readonly FinderRow[];
  /** The rows for what the field says now, while `rows` are still those of a letter ago. */
  latest?: () => readonly FinderRow[];
  /** More may be on its way, so an empty list is not the answer yet. */
  busy?: boolean;
  close: () => void;
}) {
  const id = useId();
  const list = useRef<HTMLUListElement>(null);
  const rows = arrived ?? NONE;
  // The current row by its id, so rows that arrive above it do not change what Enter opens. Nothing chosen means the first.
  const [picked, setPicked] = useState<string>();
  const step = useIsMobile() ? PHONE_STEP : STEP;
  const [drawn, setDrawn] = useState(step);
  const [of, setOf] = useState(value);
  if (of !== value) {
    setOf(value);
    setPicked(undefined);
    setDrawn(step);
  }
  const at = Math.max(0, rows.findIndex((row) => row.id === picked));
  const row = rows[at] as FinderRow | undefined;

  // Set by the arrows only: a row under the pointer is in view already.
  const follow = useRef(false);
  useLayoutEffect(() => {
    const box = list.current;
    const current = follow.current && box?.children[at];
    follow.current = false;
    if (!box || !(current instanceof HTMLElement)) return;
    const { offsetTop: top, offsetHeight: height } = current;
    if (top < box.scrollTop) box.scrollTop = at ? top : 0;
    else if (top + height > box.scrollTop + box.clientHeight) box.scrollTop = top + height - box.clientHeight + 10;
  }, [at, drawn]);
  // Straight away, for a person who types on: the window itself waits a frame, and the letters of that frame would go to the page. It
  // has noted by then where the focus goes back to.
  useLayoutEffect(() => queueMicrotask(() => field()?.focus()), []);

  // To the top for new words. Only a list that has moved is asked, since asking lays the page out.
  const moved = useRef(false);
  useEffect(() => {
    if (moved.current) list.current?.scrollTo(0, 0);
    moved.current = false;
  }, [value]);

  const go = (to: number) => {
    if (!rows.length) return;
    const next = (to + rows.length) % rows.length;
    follow.current = true;
    setPicked(rows[next].id);
    if (next + 3 > drawn) setDrawn(next + step);
  };
  const choose = ({ run, stays, why }: FinderRow) => {
    if (why) return;
    if (!stays) close();
    run();
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (composing(e)) return;
    if (modifierShortcut(e, 'k')) return close();
    const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: rows.length - 1 }[e.key] ?? (e.ctrlKey && !e.metaKey ? { n: at + 1, j: at + 1, p: at - 1 }[e.key] : undefined);
    if (to !== undefined) go(to);
    else if (e.key === 'Enter') {
      // Enter may come before the rows for the last letter do.
      const now = latest?.();
      const wanted = now ? (now.find((r) => r.id === picked) ?? now[0]) : row;
      if (wanted) choose(wanted);
    } else if (e.key === 'Backspace' && !value && onLeave) onLeave();
    else return;
    e.preventDefault();
  };
  const indexOf = (e: { target: EventTarget }) => {
    const item = e.target instanceof Element && e.target.closest('[role="option"]');
    return item && list.current ? [...list.current.children].indexOf(item) : -1;
  };

  return (
    <>
      <div className="finder-field">
        {lead && <span data-slot="finder-step">{lead}</span>}
        <input
          type="text"
          role="combobox"
          aria-label={lead ?? placeholder}
          aria-expanded
          aria-autocomplete="list"
          aria-controls={id}
          aria-activedescendant={row && `${id}-${at}`}
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="go"
          placeholder={placeholder}
          value={value}
          onChange={(e) => onValueChange(e.target.value)}
          onKeyDown={onKeyDown}
        />
        <DialogPrimitive.Close className="finder-close">Cancel</DialogPrimitive.Close>
      </div>
      <ul
        ref={list}
        id={id}
        role="listbox"
        aria-label={lead ?? 'Results'}
        aria-busy={busy || !arrived || undefined}
        data-coming={!arrived || undefined}
        // The field keeps the focus, and its keyboard on a phone.
        onMouseDown={(e) => e.preventDefault()}
        onPointerMove={(e) => {
          const to = e.pointerType === 'touch' ? -1 : indexOf(e);
          if (to >= 0 && to !== at) setPicked(rows[to].id);
        }}
        onClick={(e) => {
          const to = indexOf(e);
          if (to >= 0) choose(rows[to]);
        }}
        onScroll={(e) => {
          moved.current = true;
          const { scrollTop, clientHeight, scrollHeight } = e.currentTarget;
          if (drawn < rows.length && scrollTop + clientHeight * 1.5 >= scrollHeight) setDrawn(drawn + step);
        }}
      >
        {rows.slice(0, drawn).map((item, i) => (
          <Row key={item.id} id={`${id}-${i}`} row={item} current={i === at} />
        ))}
      </ul>
      {arrived && !rows.length && (
        <p role="status" data-slot="finder-empty">
          {busy ? '' : 'Nothing by that name.'}
        </p>
      )}
    </>
  );
}

const Row = memo(function Row({ id, row, current }: { id: string; row: FinderRow; current: boolean }) {
  return (
    <li id={id} role="option" aria-selected={current} data-slot="finder-row" data-row={row.id} data-checked={row.checked || undefined} aria-disabled={!!row.why || undefined}>
      {row.icon}
      <span data-slot="finder-label">{row.label}</span>
      {row.checked ? <small>In use</small> : row.why ? <small data-slot="finder-why">{row.why}</small> : (row.note || row.keys) && <small data-slot="finder-note">{row.note}</small>}
      {row.keys && !row.checked && !row.why && <ShortcutKeys id={row.keys} />}
    </li>
  );
});
