/* Colours by lightness, chroma and hue (Björn Ottosson's OKLCH), for the few places that make one colour from another. */

export type Lch = { l: number; c: number; h: number };
type Three = [number, number, number];

const linear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const encoded = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);

/** `#ea4711`, or its short form, as red, green and blue from 0 to 1. */
export function channels(hex: string): Three | null {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const h = m[1].length === 3 ? [...m[1]].map((c) => c + c).join('') : m[1];
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255) as Three;
}

/** A hex colour in OKLab, or null if it is not a hex colour. */
export function oklab(hex: string): Three | null {
  const rgb = channels(hex);
  if (!rgb) return null;
  const [r, g, b] = rgb.map(linear);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

export function lch(hex: string): Lch | null {
  const lab = oklab(hex);
  return lab && { l: lab[0], c: Math.hypot(lab[1], lab[2]), h: ((Math.atan2(lab[2], lab[1]) * 180) / Math.PI + 360) % 360 };
}

function rgb({ l, c, h }: Lch): Three {
  const a = c * Math.cos((h * Math.PI) / 180);
  const b = c * Math.sin((h * Math.PI) / 180);
  const x = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const y = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const z = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * x - 3.3077115913 * y + 0.2309699292 * z,
    -1.2684380046 * x + 2.6097574011 * y - 0.3413193965 * z,
    -0.0041960863 * x - 0.7034186147 * y + 1.707614701 * z,
  ];
}
const fits = (c: Three) => c.every((v) => v > -0.0001 && v < 1.0001);

/** As hex. A colour the screen cannot show gives up chroma, never lightness or hue. */
export function hex({ l, c, h }: Lch): string {
  const light = Math.min(1, Math.max(0, l));
  let most = c;
  if (!fits(rgb({ l: light, c, h }))) {
    let low = 0;
    for (let i = 0; i < 12; i++) {
      const half = (low + most) / 2;
      if (fits(rgb({ l: light, c: half, h }))) low = half;
      else most = half;
    }
    most = low;
  }
  const out = rgb({ l: light, c: most, h }).map((v) => Math.round(encoded(Math.min(1, Math.max(0, v))) * 255));
  return '#' + out.map((v) => v.toString(16).padStart(2, '0')).join('');
}

/** `t` of the way from one hex colour to another. */
export function blend(a: string, b: string, t: number): string {
  const from = channels(a)!;
  const to = channels(b)!;
  return '#' + from.map((v, i) => Math.round((v + (to[i] - v) * t) * 255).toString(16).padStart(2, '0')).join('');
}
