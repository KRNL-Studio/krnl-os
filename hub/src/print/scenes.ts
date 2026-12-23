import { ease, mix, settle, type Palette } from './ink';
import type { MarkValues } from './shaders';

/* The sums behind the prints: where the mark sits for a size of screen, and a print at rest for anywhere that wants one. */

/** How the mark is placed on a screen this size. `phone` is the layout under 900 px. A phone on its side has the words on the left
 *  and the mark on the right, so nothing has to fade out under them (landing.css has the same numbers). */
export function place(width: number, height: number) {
  if (height <= 560 && width >= height * 1.25)
    return {
      phone: true,
      zoom: height * 0.0041,
      x: width * 0.76,
      y: height * 0.54,
      cell: 7,
      spread: height * 0.68,
      floor: [height, height * 1.2] as const,
    };
  const phone = width <= 900;
  return {
    phone,
    zoom: Math.min(height * 0.00412, width * 0.0061),
    x: width * 0.5,
    y: height * (phone ? 0.36 : 0.415),
    cell: phone ? 7 : 9,
    spread: phone ? width * 0.82 : height * 0.68,
    /** Where the light fades out under the words: from and to, down the page. */
    floor: phone ? ([height * 0.5, height * 0.66] as const) : ([height * 0.6, height * 0.83] as const),
  };
}

const inks = ({ bg, deep, ink, hot, chalk }: Palette) => ({ bg, deep, ink, hot, chalk });

export type HeroPose = {
  width: number;
  height: number;
  time: number;
  /** From scattered blocks to the whole print, 0 to 1. */
  reveal: number;
  /** How far the page has scrolled into the print, 0 to 1. */
  dive: number;
  press: number;
  light: readonly [number, number];
  lens: number;
};

/** The hero: the mark, and the dive into the point at its centre. */
export function hero(
  palette: Palette,
  { width, height, time, reveal, dive, press, light, lens }: HeroPose,
): MarkValues {
  const f = place(width, height);
  const grow = ease(Math.min(1, dive * 1.04));
  // The dive ends with the point, 9 units across, filling the screen from corner to corner.
  const full = (Math.hypot(width, height) * 0.62) / 9;
  const aim = Math.min(1, grow * 2.2);
  return {
    ...inks(palette),
    time,
    center: [f.x + grow * (width * 0.5 - f.x), f.y + grow * (height * 0.5 - f.y)],
    focus: [mix(97, 100, aim), mix(112, 85, aim)],
    light,
    lens: lens * (1 - grow),
    zoom: f.zoom * Math.exp(grow * Math.log(full / f.zoom)),
    cell: f.cell,
    reveal,
    press: ease(press),
    spread: f.spread,
    heat: 1,
    grow,
    floor: f.floor,
    top: f.phone ? [18, 96] : [26, 122],
  };
}

const AWAY = [-999, -999] as const;

type RestPose = {
  width: number;
  height: number;
  time?: number;
  /** How far it has come together, 0 to 1. */
  reveal?: number;
  light?: readonly [number, number];
  lens?: number;
  /** Where the middle of the print sits, as a share of the width and height. */
  at?: readonly [number, number];
  /** Pixels for one unit of the mark, which is about 200 units across. */
  zoom: number;
  cell?: number;
  spread: number;
  heat?: number;
  /** Where the light fades out towards the bottom: from and to, in pixels. */
  floor?: readonly [number, number];
  focus?: readonly [number, number];
};

/** The mark at rest, for the closing print, the sign-in page or an empty screen. */
export function rest(
  palette: Palette,
  {
    width,
    height,
    time = 6,
    reveal = 1,
    light = AWAY,
    lens = 0,
    at = [0.5, 0.5],
    zoom,
    cell = 9,
    spread,
    heat = 1,
    floor = [height * 2, height * 3],
    focus = [97, 112],
  }: RestPose,
): MarkValues {
  return {
    ...inks(palette),
    time,
    center: [width * at[0], height * at[1]],
    focus,
    light,
    lens,
    zoom,
    cell,
    reveal: settle(reveal),
    press: 0,
    spread,
    heat,
    grow: 0,
    floor,
    top: [-20, -10],
  };
}
