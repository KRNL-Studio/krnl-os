import { useEffect, useRef, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import { animate } from '@/lib/animate';
import { prefersReducedMotion } from '@/lib/motion';
import type { Status } from './meta';

/** How far a mouse goes before a press is a drag, and how long a finger rests before it picks a card up. */
const SLACK = 5;
const HOLD = 300;
/** Near an edge of a lane or of the board, it scrolls under the card. */
const EDGE = 56;

type Spot = { lane: HTMLElement; index: number; y: number };
type Press = { id: string; card: HTMLElement; x: number; y: number; touch: boolean };
type Flight = Press & { copy: HTMLElement; dx: number; dy: number; lastX: number; tilt: number; frame: number; spot?: Spot; moved: boolean };

/** Where a card held at (x, y) would go in: the lane under it, and its place among that lane's other cards. */
function spotAt(board: HTMLElement, id: string, x: number, y: number): Spot | undefined {
  const lane = [...board.querySelectorAll<HTMLElement>('[data-lane]')].find((el) => {
    const r = el.getBoundingClientRect();
    return x >= r.left - 5 && x < r.right + 5;
  });
  if (!lane) return undefined;
  const cards = [...lane.querySelectorAll<HTMLElement>('[data-card]')]
    .map((el) => ({ el, n: Number(el.dataset.index), rect: el.getBoundingClientRect() }))
    .sort((a, b) => a.n - b.n);
  const own = cards.find((c) => c.el.dataset.card === id);
  const others = cards.filter((c) => c !== own);
  const under = others.find((c) => y < c.rect.top + c.rect.height / 2);
  // Its own place does not count, so the cards under it are one nearer the top.
  const place = (n: number) => (own && own.n < n ? n - 1 : n);
  if (under) return { lane, index: place(under.n), y: under.rect.top - 4 };
  const last = others[others.length - 1];
  if (last) return { lane, index: place(last.n) + 1, y: last.rect.bottom - 4 };
  return { lane, index: 0, y: lane.querySelector('ol')!.getBoundingClientRect().top + 4 };
}

/**
 * Pick a card up and put it down somewhere else. A copy of the card flies, and only its transform changes, so nothing is
 * drawn by React and nothing is laid out until the card lands. Escape puts it back.
 */
export function useCardDrag(
  board: RefObject<HTMLElement | null>,
  on: {
    enabled: boolean;
    onDrop: (id: string, status: Status, index: number) => void;
    /** A finger held the card and let go without moving it. */
    onHeld: () => void;
  },
) {
  const latest = useRef(on);
  useEffect(() => {
    latest.current = on;
  });
  const flight = useRef<Flight | null>(null);
  const stop = useRef<() => void>(() => {});
  useEffect(() => {
    const el = board.current;
    // A finger that carries a card does not scroll the page. The listener has to be there before the finger is.
    const still = (e: TouchEvent) => flight.current && e.cancelable && e.preventDefault();
    el?.addEventListener('touchmove', still, { passive: false });
    return () => {
      el?.removeEventListener('touchmove', still);
      stop.current();
    };
  }, [board]);

  return (e: ReactPointerEvent) => {
    const target = e.target instanceof Element ? e.target : null;
    const card = target?.closest<HTMLElement>('[data-card]');
    const el = board.current;
    const root = el?.closest<HTMLElement>('.issues');
    if (!latest.current.enabled || !card || !el || !root || e.button || target?.closest('button, input')) return;
    stop.current();
    const press: Press = { id: card.dataset.card!, card, x: e.clientX, y: e.clientY, touch: e.pointerType === 'touch' };
    const marker = document.createElement('div');
    marker.className = 'issue-drop';
    let at = { x: press.x, y: press.y };
    let over: HTMLElement | undefined;

    const lift = () => {
      const rect = card.getBoundingClientRect();
      const copy = card.cloneNode(true) as HTMLElement;
      copy.removeAttribute('data-card');
      copy.className = 'issue-flying';
      copy.inert = true;
      copy.style.width = `${rect.width}px`;
      const home = root.getBoundingClientRect();
      root.append(marker, copy);
      card.dataset.lifted = '';
      root.dataset.dragging = '';
      const fly: Flight = {
        ...press,
        copy,
        dx: rect.left - home.left - press.x,
        dy: rect.top - home.top - press.y,
        lastX: at.x,
        tilt: 0,
        frame: 0,
        moved: !press.touch,
      };
      flight.current = fly;
      const tick = () => {
        const speed = at.x - fly.lastX;
        fly.lastX = at.x;
        fly.tilt += (Math.max(-8, Math.min(8, speed * 0.7)) - fly.tilt) * 0.16;
        copy.style.transform = `translate3d(${at.x + fly.dx}px, ${at.y + fly.dy}px, 0) rotate(${prefersReducedMotion() ? 0 : fly.tilt}deg)`;
        const wide = el.getBoundingClientRect();
        if (at.x < wide.left + EDGE) el.scrollLeft -= 10;
        else if (at.x > wide.right - EDGE) el.scrollLeft += 10;
        const spot = fly.moved ? spotAt(el, fly.id, at.x, at.y) : undefined;
        fly.spot = spot;
        if (over !== spot?.lane) {
          over?.removeAttribute('data-over');
          over = spot?.lane;
          over?.setAttribute('data-over', '');
        }
        marker.hidden = !spot;
        if (spot) {
          const list = spot.lane.querySelector('ol')!;
          const box = list.getBoundingClientRect();
          if (at.y < box.top + EDGE) list.scrollTop -= 9;
          else if (at.y > box.bottom - EDGE) list.scrollTop += 9;
          const y = Math.max(box.top, Math.min(box.bottom, spot.y));
          marker.style.width = `${box.width}px`;
          marker.style.transform = `translate(${box.left - home.left}px, ${y - home.top}px)`;
        }
        fly.frame = requestAnimationFrame(tick);
      };
      tick();
    };

    const hold = press.touch ? window.setTimeout(lift, HOLD) : 0;
    const move = (m: PointerEvent) => {
      at = { x: m.clientX, y: m.clientY };
      const far = Math.hypot(at.x - press.x, at.y - press.y) > SLACK;
      if (flight.current) flight.current.moved ||= far;
      else if (far && press.touch) stop.current();
      else if (far) lift();
    };
    const up = () => {
      const fly = flight.current;
      stop.current();
      if (!fly) return;
      // The press that carried a card is not also a click on it.
      const swallow = (c: MouseEvent) => {
        c.preventDefault();
        c.stopPropagation();
      };
      window.addEventListener('click', swallow, { capture: true, once: true });
      window.setTimeout(() => window.removeEventListener('click', swallow, { capture: true }), 0);
      if (!fly.moved) return latest.current.onHeld();
      const { spot } = fly;
      const status = spot?.lane.dataset.lane as Status | undefined;
      const same = spot && spot.lane.contains(card) && spot.index === Number(card.dataset.index);
      if (spot && status && !same) latest.current.onDrop(fly.id, status, spot.index);
      land(el, root, fly);
    };
    const key = (k: KeyboardEvent) => {
      if (k.key !== 'Escape' || !flight.current) return;
      k.preventDefault();
      k.stopPropagation();
      const fly = flight.current;
      stop.current();
      land(el, root, fly);
    };
    const cancel = () => stop.current();
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
    window.addEventListener('keydown', key, true);
    stop.current = () => {
      window.clearTimeout(hold);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
      window.removeEventListener('keydown', key, true);
      const fly = flight.current;
      flight.current = null;
      stop.current = () => {};
      over?.removeAttribute('data-over');
      marker.remove();
      delete root.dataset.dragging;
      if (!fly) return;
      cancelAnimationFrame(fly.frame);
      delete card.dataset.lifted;
      // `land` takes the copy over. Without it, as on a cancelled press, the copy goes at once.
      queueMicrotask(() => !fly.copy.dataset.landing && fly.copy.remove());
    };
  };
}

/** Let the copy settle on the card, wherever the card is by the next frame. */
function land(board: HTMLElement, root: HTMLElement, { id, copy }: Flight) {
  copy.dataset.landing = '';
  if (prefersReducedMotion()) return copy.remove();
  requestAnimationFrame(() => {
    const card = board.querySelector<HTMLElement>(`[data-card="${id}"]`);
    const home = root.getBoundingClientRect();
    const to = card?.getBoundingClientRect();
    if (card) card.dataset.lifted = '';
    const end = to ? { transform: `translate3d(${to.left - home.left}px, ${to.top - home.top}px, 0) rotate(0deg)` } : { opacity: 0 };
    const done = () => {
      copy.remove();
      if (card) delete card.dataset.lifted;
    };
    const fall = animate(copy, [{}, end], { duration: 260, easing: 'cubic-bezier(.2,.85,.2,1)' });
    fall.onfinish = done;
    fall.oncancel = done;
  });
}
