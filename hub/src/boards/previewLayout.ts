/* A board as boxes, drawn from the snapshot the board page already holds, while the canvas starts
   (KOB-83). The canvas loads its scripts and lays its cards out in a frame of its own, a few hundred
   milliseconds after the board arrives. Until it says it is ready, BoardPreview draws each card where
   the canvas will put it, at the zoom it opens at, so the board's shape is on screen at once and
   nothing moves when the canvas takes over. Every number here is the canvas's own (public/canvas/app.js
   and its stylesheets): tests/boardPreview.test.ts reads them from there, and the board-preview
   journey checks each box lands on its card. */

/** A shape (KOB-104) is drawn as its outline; a card without one is a rounded box. */
export type PreviewShape = 'rectangle' | 'ellipse' | 'diamond';
export type PreviewCard = { x: number; y: number; w: number; h: number; fill: string | null; border: boolean; shape?: PreviewShape };
const SHAPES = new Set<unknown>(['rectangle', 'ellipse', 'diamond']);
export type PreviewView = { width: number; height: number; readonly: boolean; sideOpen: boolean };
export type PreviewCamera = { x: number; y: number; z: number };

/** The canvas's note colours (FILLS in app.js), by the app's names for the same tokens. */
export const PREVIEW_FILLS: Record<string, string> = {
  white: 'var(--card)',
  butter: 'var(--hue-orange-bg)',
  sage: 'var(--success-bg)',
  sky: 'var(--info-bg)',
  blush: 'var(--hue-pink-bg)',
  paper: 'var(--ink-100)',
  ink: 'var(--ink-100)',
};
const DEFAULT_W = 380;
const DEFAULT_H = 160;
const SIDE = 320;

type StoredCard = {
  id?: unknown;
  x?: unknown;
  y?: unknown;
  width?: { mode?: string; value?: number };
  height?: { mode?: string; value?: number };
  chrome?: { background?: boolean; border?: boolean; fill?: string; shape?: unknown };
};

/** Numbers only: a board is anyone's to write, and these end up in markup (previewMarkup). */
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const length = (v: unknown) => (finite(v) && v > 0 ? v : 0);
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
/** A value under one of the record's own names: never a name every object has (constructor). */
const own = <T>(record: Record<string, T>, name: unknown): T | undefined =>
  typeof name === 'string' && Object.prototype.hasOwnProperty.call(record, name) ? record[name] : undefined;

/** The board's own cards, at the size the canvas last measured each one (its size cache), or else the size it starts from. */
export function previewCards(board: string, sizes: string | null): PreviewCard[] {
  let cards: StoredCard[] = [];
  let measured: Record<string, { w?: number; h?: number }> = {};
  try {
    const parsed = JSON.parse(board) as { cards?: StoredCard[] };
    cards = Array.isArray(parsed.cards) ? parsed.cards : [];
  } catch {
    return [];
  }
  try {
    const parsed: unknown = sizes ? JSON.parse(sizes) : {};
    measured = isObject(parsed) ? (parsed as typeof measured) : {};
  } catch {
    measured = {};
  }
  const out: PreviewCard[] = [];
  for (const c of cards) {
    if (!isObject(c) || !finite(c.x) || !finite(c.y)) continue;
    const size = own(measured, c.id);
    const w = length(size?.w) || (c.width?.mode === 'fixed' && length(c.width.value)) || DEFAULT_W;
    const h = length(size?.h) || (c.height?.mode === 'fixed' && length(c.height.value)) || DEFAULT_H;
    const fill = c.chrome?.background ? (own(PREVIEW_FILLS, c.chrome.fill) ?? PREVIEW_FILLS.white) : null;
    const shape = SHAPES.has(c.chrome?.shape) ? (c.chrome!.shape as PreviewShape) : undefined;
    out.push({ x: c.x, y: c.y, w, h, fill, border: !!c.chrome?.border, ...(shape ? { shape } : {}) });
  }
  return out;
}

/** What the canvas's bars take of the foot of its window (footInset in app.js). */
function footOf({ width, sideOpen, readonly }: PreviewView): number {
  const oneLine = width < 841 ? 656 : width < 1080 ? 984 : 1224;
  return readonly || width - (sideOpen ? SIDE : 0) >= oneLine ? 84 : 144;
}

/** Where the canvas's Fit puts the board when it opens (camera.fit and railInset in app.js). Null when the canvas would wait for a real viewport. */
export function fitPreview(cards: PreviewCard[], view: PreviewView): PreviewCamera | null {
  if (!cards.length) return null;
  // The tool bar runs along the bottom (chrome.css), so railInset is 0 and the board has the whole width.
  const availW = view.width - (view.sideOpen ? SIDE + 60 : 80);
  const availH = Math.max(view.height - 70 - footOf(view), 80);
  if (availW < 200 || view.height < 160) return null;
  let x0 = Infinity,
    y0 = Infinity,
    x1 = -Infinity,
    y1 = -Infinity;
  for (const c of cards) {
    x0 = Math.min(x0, c.x);
    y0 = Math.min(y0, c.y);
    x1 = Math.max(x1, c.x + c.w);
    y1 = Math.max(y1, c.y + c.h);
  }
  const w = Math.max(x1 - x0, 1);
  const h = Math.max(y1 - y0, 1);
  const z = Math.min(availW / w, availH / h, 1);
  return {
    z,
    x: 40 - x0 * z + Math.max(0, (availW - w * z) / 2),
    y: 70 - y0 * z + Math.max(0, (availH - h * z) / 2),
  };
}

/** Every card as a rounded box, in board units, as one piece of SVG: two thousand elements one at a
 *  time were a tenth of a second before anything showed. Its values are numbers and this file's colours. */
export function previewMarkup(cards: PreviewCard[]): string {
  let out = '';
  for (const c of cards) {
    // A border is drawn on the box's edge, half in and half out: in by half its width, it ends where the card does.
    const inset = c.border ? 0.5 : 0;
    if (c.shape === 'ellipse' || c.shape === 'diamond') {
      const paint = ` fill="${c.fill ?? 'none'}" stroke="${c.border ? 'var(--muted-foreground)' : 'none'}" stroke-width="1.5"/>`;
      const cx = c.x + c.w / 2,
        cy = c.y + c.h / 2;
      out +=
        c.shape === 'ellipse'
          ? `<ellipse cx="${cx}" cy="${cy}" rx="${Math.max(c.w / 2 - inset, 0)}" ry="${Math.max(c.h / 2 - inset, 0)}"` + paint
          : `<path d="M${cx} ${c.y + inset}L${c.x + c.w - inset} ${cy}L${cx} ${c.y + c.h - inset}L${c.x + inset} ${cy}Z"` + paint;
      continue;
    }
    out +=
      `<rect x="${c.x + inset}" y="${c.y + inset}" width="${Math.max(c.w - 2 * inset, 0)}" height="${Math.max(c.h - 2 * inset, 0)}" rx="${c.shape ? 2 : 'var(--radius-lg)'}"` +
      ` fill="${c.fill ?? 'none'}" stroke="${c.border ? (c.shape ? 'var(--muted-foreground)' : 'var(--input)') : 'none'}"/>`;
  }
  return out;
}

/** The grid of dots under the board, as the canvas draws it (camera.apply). Its layer starts 100px out. */
export function previewDots(camera: PreviewCamera) {
  let step = 26 * camera.z;
  while (step < 13) step *= 4;
  while (step > 96) step /= 4;
  return {
    backgroundImage:
      'radial-gradient(circle at 1px 1px, color-mix(in oklch, var(--foreground) 15%, transparent) 1px, transparent 1.2px)',
    backgroundSize: `${step}px ${step}px`,
    backgroundPosition: `${(camera.x % step) - 100}px ${(camera.y % step) - 100}px`,
  };
}
