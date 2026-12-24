import { approach, clamp, mix, part, place, settle, type HeroPose } from '@/print';

/* What the hero does with a finger, a scroll and the passing of time. There is no page and no React in here, so a test can run it
   frame by frame. Every step is worked out from elapsed time: 60 frames a second and 120 end in the same place. */

/** The print comes together. */
const REVEAL = 2300;
/** How long to hold, and how long it takes to let go again. */
const HOLD = 1150;
const LET_GO = 420;
/** A press this short is a click, and a click opens the print by itself. */
const CLICK = 0.26;
/** The dive that follows, and the next words coming up after it. */
export const DIVE = 2100;

type HeroStep = {
  width: number;
  height: number;
  now: number;
  dt: number;
  /** Seconds of drift. */
  time: number;
  /** How far the page has scrolled into the print, 0 to 1. */
  dive: number;
  /** The whole print is already on the page, as a still picture, so there is nothing left to come together. */
  whole: boolean;
  /** How wide the tag is. */
  tag: number;
};

export function heroMotion() {
  /** When the first frame was shown, or null until it has been. */
  let began: number | null = null;
  const finger = { x: 0, y: 0, on: false, mouse: false };
  const light = { x: 0, y: 0, lens: 0, placed: false };
  const label = { x: 0, y: 0, placed: false };
  let holding = false;
  let byItself = false;
  let press = 0;
  /** How far in the print still was when the finger came down. */
  let from = 0;
  let opened = false;
  /** The finger that is down, or was last, has opened the print. */
  let spent = false;

  return {
    move(x: number, y: number, mouse: boolean) {
      Object.assign(finger, { x, y, on: true, mouse });
    },
    leave() {
      finger.on = false;
    },
    hold() {
      holding = true;
      spent = false;
      // Back at the top and pressed again before the last press has let go: this one starts afresh.
      if (opened) press = 0;
      opened = false;
      from = press;
    },
    letGo() {
      holding = false;
    },
    /** A click from a mouse, a finger, a key or a screen reader. The one that ends a long press does nothing more, however long
     *  after the print opened it comes. */
    click(byKey: boolean) {
      if (!opened && (byKey || (press - from < CLICK && !spent))) byItself = true;
      spent = false;
    },
    /** The first frame has been seen, so the print starts to come together. */
    begin(now: number) {
      began ??= now;
    },
    step({ width, height, now, dt, time, dive, whole, tag }: HeroStep) {
      const f = place(width, height);
      if (whole) began = -Infinity;
      const reveal = began === null ? 0 : settle(clamp((now - began) / REVEAL));

      // The light follows the pointer, and wanders round the centre of the print when there is none.
      const near = approach(dt, 90);
      const lit = finger.on
        ? finger
        : { x: f.x + (5 + Math.sin(time * 0.5) * 34) * f.zoom, y: f.y + Math.cos(time * 0.37) * 34 * f.zoom };
      light.x = light.placed ? mix(light.x, lit.x, near) : lit.x;
      light.y = light.placed ? mix(light.y, lit.y, near) : lit.y;
      light.lens = mix(light.lens, finger.on ? 1 : 0.42, near);
      light.placed = true;
      const following =
        finger.on && Math.abs(light.x - lit.x) + Math.abs(light.y - lit.y) + Math.abs(light.lens - 1) * 100 > 0.5;

      const pressing = holding || byItself;
      press = clamp(press + (pressing ? dt / HOLD : -dt / LET_GO));
      const open = press >= 1 && !opened;
      if (open) {
        opened = true;
        spent = holding;
        holding = byItself = false;
      } else if (press === 0) opened = false;

      const over = finger.on && finger.mouse;
      const want = over
        ? { x: Math.min(width - tag - 14, finger.x + 16), y: finger.y + 14 }
        : f.phone
          ? { x: f.x - tag / 2, y: f.y + 16 * f.zoom }
          : { x: Math.min(width - tag - 14, f.x + 14 * f.zoom), y: f.y - 27 * f.zoom - 20 };
      const closer = approach(dt, 55);
      label.x = label.placed ? mix(label.x, want.x, closer) : want.x;
      label.y = label.placed ? mix(label.y, want.y, closer) : want.y;
      label.placed = true;
      const trailing = Math.abs(label.x - want.x) + Math.abs(label.y - want.y) > 0.1;

      const pose: HeroPose = { width, height, time, reveal, dive, press, light: [light.x, light.y], lens: light.lens };
      return {
        pose,
        /** The words fade as the dive begins. */
        words: clamp(1 - dive * 5),
        tag: { x: label.x, y: label.y, scale: 1 - press * 0.06, opacity: part(reveal, 0.93, 1) },
        /** The names of what runs in are shown. */
        arrived: reveal > 0.96,
        press,
        /** Held for long enough, just now. */
        open,
        moving: reveal < 1 || following || trailing || press > 0 || pressing,
      };
    },
  };
}
