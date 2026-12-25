import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { whenSettled } from '@/lib/idle';
import { onAwake, slept } from '@/lib/overSleep';
import type { LampPlace, Press } from '@/print/app/press';
import type { PrintState } from '@/print/print';
import { layoutKey } from '@/shell/layout';
import { homeShape, shapeFor } from '@/print/app/initial';
import { phoneQuery } from '@/hooks/use-mobile';
import { artOf } from '@/theme/contract';
import { activeLook, activeTheme, activeWorld, subscribeTheme, wearing } from '@/theme/resolver';
import { usePrintLevel } from '@/theme/useLook';
import { hushUnderWords, underWords } from '@/theme/world';
import type { Backdrop } from './backdrop';
import { deviceState, deviceStep, foundCard, foundSlow, insists, keepStep, onDevice, onLowBattery } from './device';
import { desk } from './places';
import { onGather, onScene, scene, type View } from './stage';
import './living.css';

/* The one print under the app. It is mounted once, above the routes, and stays for the life of the page. Nothing waits for it: the
   ground is painted by CSS, and the engine arrives after the page does. A theme without art has no canvas and never loads it. */

const TABLET = 1080;
/** How far under its cursor's point a tag reaches. */
const TAG = 64;

/** How wide the sidebar is, and how tall the line that stands in its place. A page that opens asks for this, so it is read again only
    when they can have changed. */
let frame = { of: '', rail: 0, bar: 0 };
function frameAt(width: number) {
  const root = document.documentElement;
  const of = `${width} ${activeLook().words} ${root.dataset.layout}`;
  if (frame.of !== of) {
    const styles = getComputedStyle(root);
    const read = (name: string) => Number.parseFloat(styles.getPropertyValue(name)) || 0;
    frame = { of, rail: read('--rail'), bar: read('--bar') };
  }
  return frame;
}

function view(): View {
  const { innerWidth: width, innerHeight: height } = window;
  const phone = matchMedia(phoneQuery).matches;
  const beside = phone ? 0 : frameAt(width).rail;
  const onRight = document.documentElement.dataset.side === 'right';
  return {
    width,
    height,
    phone,
    tablet: !phone && width < TABLET,
    quiet: artOf(activeTheme()).print !== 'full',
    left: onRight ? 0 : beside,
    right: onRight ? width - beside : width,
    hush: hushUnderWords(activeWorld()),
    room: scene().room,
  };
}

export function LivingPrint() {
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.setAttribute('data-frame', '');
    return () => root.removeAttribute('data-frame');
  }, []);
  return usePrintLevel() === 'off' ? <div className="living" data-surface="frame" aria-hidden /> : <Print />;
}

function Print() {
  const host = useRef<HTMLDivElement>(null);
  const tags = useRef<HTMLDivElement>(null);
  const { lamps } = useSyncExternalStore(onScene, scene);

  // Measured once for each set of tags, not in the frames that move them.
  useLayoutEffect(() => {
    for (const tag of tags.current?.children ?? []) if (tag instanceof HTMLElement) tag.dataset.wide = String(tag.offsetWidth);
  }, [lamps]);

  useEffect(() => {
    const at = host.current;
    if (!at) return;
    let press: Press | undefined;
    let over = false;
    let gone = false;
    let asked = false;
    let shown = false;
    let ready: readonly string[] | undefined;
    let low = false;
    let begin: (() => void) | undefined;
    let behind: Backdrop | undefined;
    const still = matchMedia('(prefers-reduced-motion: reduce)');

    const follow = () => {
      const { project, shape, place = desk, art, still: covered, soon = [], lamps: lit = [] } = scene();
      const theme = activeTheme();
      const full = artOf(theme).print === 'full';
      shown = full || Boolean(art);
      if (shown) load();
      const picture = project || shape || behind?.missing === theme.own?.picture?.hash ? undefined : theme.own?.picture;
      if (!press && !picture && !behind) return;
      const where = view();
      const { tones, ...placed } = place(where);
      // Every place is measured from the top of the page.
      const { bar } = frameAt(where.width);
      const spot = bar ? { ...placed, y: placed.y + bar, down: placed.down && ([placed.down[0] + bar, placed.down[1] + bar] as const) } : placed;
      const colours = activeWorld();
      const { width, height, phone } = where;
      if (picture && wearing.Backdrop) behind ??= new wearing.Backdrop(at, follow);
      behind?.show(picture && shown ? { picture, world: colours, spot, where } : undefined);
      if (!press) return;
      const { motion } = theme.values;
      const device = deviceState();
      // A page that comes back from sleep had its print already, so that makes no entrance.
      press.calm = !!slept() || still.matches || motion.still || motion.distance === 0 || (device === 'moving' ? low && !insists() : true);
      press.drifts = full && !covered;
      room = { width, foot: spot.down?.[1] ?? height, tags: phone ? 1 : 3 };
      press.set({ shape: shape ?? (project ? shapeFor(project.name) : homeShape(theme)), look: tones === 'under' ? underWords(colours) : colours[tones ? 'tints' : 'print'], spot: shown && !picture ? spot : { ...spot, hush: 1 } });
      press.shine(lit);
      if (soon === ready) return;
      ready = soon;
      for (const name of new Set(['mark', ...soon.map(shapeFor)])) press.prepare(name);
    };
    // A tag stays in the window, and off the words: on a phone they lie under the print, and only one tag has room above them.
    let room = { width: 0, foot: 0, tags: 0 };
    const place = (places: LampPlace[]) => {
      [...(tags.current?.children ?? [])].forEach((tag, i) => {
        if (!(tag instanceof HTMLElement)) return;
        const spot = places.find((p) => p.id === tag.dataset.lamp);
        const seen = spot && spot.lit > 0.5 && i < room.tags && spot.y + TAG < room.foot;
        tag.style.setProperty('opacity', seen ? '1' : '0');
        if (!spot) return;
        const x = Math.min(spot.x - 3, room.width - Number(tag.dataset.wide ?? 0) - 12);
        tag.style.setProperty('transform', `translate3d(${x}px,${spot.y - 3}px,0)`);
      });
    };
    const load = () => {
      if (asked) return;
      asked = true;
      void import('@/print/app/start').then(({ start }) => {
        if (gone) return;
        begin = () => {
          press?.dispose();
          ready = undefined;
          const onState = (state: PrintState) => (state === 'live' || state === 'still') && foundCard(state === 'live');
          press = start(at, deviceStep(), { onLamps: place, onSlow: foundSlow, onState, insist: insists() });
          follow();
        };
        begin();
      });
    };
    follow();
    // A page that opened without the print still gets it ready once it has its own words, so the first page that has it does not wait.
    const stopWaiting = whenSettled(load);

    // The pointer is over the print when it is over nothing that stands on it.
    const move = (e: PointerEvent) => {
      const on =
        shown &&
        e.pointerType !== 'touch' &&
        e.target instanceof Element &&
        // A poster shows through the first part of the page under it.
        (e.target.matches('.cover-gap') || !e.target.closest('[data-surface="page"],[role="dialog"],nav,button,a,input'));
      if (on || over) press?.touch(on ? { x: e.clientX, y: e.clientY } : null);
      over = on;
    };
    // Someone who asks for a print that moves gets a new one: this one may have settled for a picture.
    let insisted = insists();
    const device = () => {
      const again = insisted !== insists();
      insisted = insists();
      if (again) begin?.();
      else follow();
    };
    const hide = () => document.hidden && press && keepStep(press.step);
    const battery = onLowBattery((is) => {
      low = is;
      follow();
    });
    const stops = [onScene(follow), subscribeTheme(follow), onGather(() => press?.again()), onDevice(device), onAwake(follow), battery];
    window.addEventListener('resize', follow);
    window.addEventListener(layoutKey, follow);
    window.addEventListener('pointermove', move, { passive: true });
    still.addEventListener('change', follow);
    document.addEventListener('visibilitychange', hide);
    return () => {
      gone = true;
      stopWaiting();
      for (const stop of stops) stop();
      window.removeEventListener('resize', follow);
      window.removeEventListener(layoutKey, follow);
      window.removeEventListener('pointermove', move);
      still.removeEventListener('change', follow);
      document.removeEventListener('visibilitychange', hide);
      press?.dispose();
      behind?.dispose();
    };
  }, []);

  return (
    <div className="living" data-surface="frame" aria-hidden>
      <div ref={host} className="living-sheet" />
      <div ref={tags} className="living-tags">
        {lamps?.map((lamp, i) => (
          <div key={lamp.id} data-lamp={lamp.id} className="living-tag" data-second={i % 2 ? '' : undefined}>
            <Cursor />
            <span>
              {lamp.name}
              {lamp.task && <small>{lamp.task}</small>}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

/** The cursor every AI has in KRNL. */
function Cursor() {
  return (
    <svg viewBox="0 0 28 36" aria-hidden>
      <path d="M3 2v28l7.2-7 5.4 11 5.4-2.5-5-10.8H26z" />
    </svg>
  );
}
