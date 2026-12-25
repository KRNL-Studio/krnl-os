/* Download a board, or the cards selected on it, as a PNG or a PDF (KOB-108). The canvas readies the part to
   draw (Atlas.exportScene in public/canvas/app.js), and this copies its #viewport into an SVG picture with the
   canvas's own stylesheets, then draws that on a canvas: only the board, never the tool rail, the panel or the
   bars around it. A copy that carries the stylesheets looks exactly like the board, and stays quick on a big one
   where copying every element's computed style took a minute for 2,000 cards. Loaded only when someone exports. */
import { saveDownload } from '@/lib/saveDownload';
import { canvasFonts } from './canvasLook';
import { imagePdf } from './pdf';

export type ExportWhich = 'board' | 'selection';
export type ExportFormat = 'png' | 'pdf';

/** Where on the board to draw, in board pixels, and the colour behind it. */
export type ExportScene = { x: number; y: number; width: number; height: number; cards: number; background: string };

export type ExportCanvas = {
  exportPicked(): string[];
  exportScene(which: ExportWhich): ExportScene | null;
  /** The link to a picture on the canvas, by the name its element carries. */
  picture?(name: string): string | null;
  exportDone(): void;
};

/* A phone's browser draws nothing on a canvas of more than about 16.7 million pixels (iOS Safari), and no
   browser draws one wider or taller than about 16,000. */
const MAX_PIXELS = 16_000_000;
const MAX_SIDE = 16_000;
/* The largest page a PDF reader shows at its size: 200 inches. */
const MAX_POINTS = 14_400;

/** Pixels in the picture for each board pixel: two, so text is sharp, unless the board is too big for that. */
export function exportScale(width: number, height: number) {
  return Math.min(2, MAX_SIDE / width, MAX_SIDE / height, Math.sqrt(MAX_PIXELS / (width * height)));
}

/** The page a PDF of it gets, in points: a board pixel is three quarters of a point, as on a screen. */
export function pdfPage(width: number, height: number) {
  const fit = Math.min(0.75, MAX_POINTS / width, MAX_POINTS / height);
  return { width: width * fit, height: height * fit };
}

/** A file name from the board's name, with nothing a computer refuses in one. */
export function exportFileName(name: string, format: ExportFormat) {
  const base = name
    // eslint-disable-next-line no-control-regex -- control characters are what this takes out
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120)
    .trim();
  return `${base || 'Canvas'}.${format}`;
}

const blobUrl = (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result as string);
    r.onerror = () => reject(r.error ?? new Error('Could not read a font'));
    r.readAsDataURL(blob);
  });

let fonts: Promise<string> | null = null;
/** The canvas's fonts as CSS a drawn copy can use. The canvas adds them from script, where a copy cannot see
 *  them, and a picture cannot load files, so each is written in whole. */
function fontsCss() {
  fonts ??= Promise.all(
    canvasFonts.map(async (f) => {
      const data = await blobUrl(await (await fetch(f.url)).blob());
      return `@font-face{font-family:${JSON.stringify(f.family)};src:url(${data}) format("woff2");font-weight:${f.weight};unicode-range:${f.unicodeRange};}`;
    }),
  )
    .then((faces) => faces.join('\n'))
    .catch(() => {
      fonts = null;
      return '';
    });
  return fonts;
}

type CanvasWin = Window & { Atlas?: Partial<ExportCanvas>; CSS?: typeof CSS };

/** Rules written for `html`, `body` and `:root` go to the two elements that stand in for them in the picture. */
export function scopeSelector(selector: string) {
  return selector.replace(/:root\b/g, '.x-html').replace(/(^|[\s>+~,(])(html|body)(?![\w-])/g, '$1.x-$2');
}

/** The canvas's stylesheets as CSS that works inside a picture. Media queries are settled as the canvas sees them
 *  now, since a picture's own size is not the screen's, and nothing moves: a picture is drawn at its first frame. */
function sheetCss(win: CanvasWin) {
  const out: string[] = [];
  const walk = (rules: CSSRuleList) => {
    for (const rule of Array.from(rules)) {
      // By name, not instanceof: the rules belong to the frame's window, not this one.
      const kind = rule.constructor.name;
      if (kind === 'CSSStyleRule') {
        const r = rule as CSSStyleRule;
        out.push(`${scopeSelector(r.selectorText)}{${r.style.cssText}}`);
      } else if (kind === 'CSSMediaRule') {
        const r = rule as CSSMediaRule;
        if (win.matchMedia(r.conditionText).matches) walk(r.cssRules);
      } else if (kind === 'CSSSupportsRule') {
        const r = rule as CSSSupportsRule;
        if (win.CSS?.supports(r.conditionText) ?? true) walk(r.cssRules);
      }
    }
  };
  for (const sheet of Array.from(win.document.styleSheets)) {
    try {
      walk(sheet.cssRules);
    } catch {
      // A sheet from elsewhere cannot be read. The canvas has none.
    }
  }
  out.push('*,*::before,*::after{animation:none!important;transition:none!important}');
  return out.join('\n');
}

const xmlText = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
const xmlAttr = (s: string) => xmlText(s).replace(/"/g, '&quot;');

/** The remote home a board is open in (src/homes): its files are read through its own transport, signed for
 *  it, as the page cannot read them directly. */
export type ImageHome = { origin: string; fetch: (path: string) => Promise<Response> };

/** Where an image in the copy is read from: this page's own files, the open remote home's (through its
 *  transport), or nowhere (another site, which cannot be read from here: a link's preview picture). */
export function imageSource(src: string, base: string, home?: ImageHome | null): (() => Promise<Response>) | null {
  const url = new URL(src, base);
  if (url.origin === location.origin) return () => fetch(url, { credentials: 'same-origin' });
  if (home && url.origin === new URL(home.origin).origin) return () => home.fetch(`${url.pathname}${url.search}`);
  return null;
}

/** A picture cannot load files, so each image in the copy is written into it. One from another site is left out.
 *  A stored picture is read whole, from the link `stored` gives for its name: the canvas shows a copy of it, the size
 *  it is seen at. */
export async function inlineImages(
  copy: HTMLElement,
  base: string,
  home?: ImageHome | null,
  stored?: (name: string) => string | null,
) {
  const known = new Map<string, Promise<string | null>>();
  const read = (src: string) => {
    let hit = known.get(src);
    if (!hit) {
      hit = (async () => {
        if (src.startsWith('data:')) return src;
        const source = imageSource(src, base, home);
        if (!source) return null;
        const res = await source();
        return res.ok ? blobUrl(await res.blob()) : null;
      })().catch(() => null);
      known.set(src, hit);
    }
    return hit;
  };
  await Promise.all(
    Array.from(copy.querySelectorAll('img')).map(async (img) => {
      const src = (img.dataset.media && stored?.(img.dataset.media)) || img.getAttribute('src');
      const data = src && (await read(src));
      if (data) img.setAttribute('src', data);
      else img.remove();
    }),
  );
}

const nextFrame = (win: Window) => new Promise((resolve) => win.requestAnimationFrame(resolve));

/** Draw the board, or the selected cards, from the canvas in `win`. Nothing to draw gives null. */
export async function drawBoard(win: CanvasWin, which: ExportWhich, home?: ImageHome | null) {
  const canvas = win.Atlas;
  if (!canvas?.exportScene || !canvas.exportDone) throw new Error('The canvas is still opening');
  const fonts = await fontsCss();
  const scene = canvas.exportScene(which);
  if (!scene) return null;
  const doc = win.document;
  let copy: HTMLElement, html: { cls: string; style: string }, body: { cls: string; style: string }, css: string;
  try {
    // A frame for the cards just mounted to be laid out.
    await nextFrame(win);
    const viewport = doc.getElementById('viewport');
    if (!viewport) throw new Error('The canvas is still opening');
    copy = viewport.cloneNode(true) as HTMLElement;
    html = { cls: doc.documentElement.className, style: doc.documentElement.getAttribute('style') ?? '' };
    body = { cls: doc.body.className, style: doc.body.getAttribute('style') ?? '' };
    css = sheetCss(win);
  } finally {
    canvas.exportDone();
  }
  // The camera's place and zoom are the screen's, not the picture's: the region's corner goes to 0,0.
  copy.style.transform = `translate(${-scene.x}px, ${-scene.y}px)`;
  copy.style.transformOrigin = '0 0';
  for (const el of copy.querySelectorAll('[contenteditable]')) el.removeAttribute('contenteditable');
  // A live widget runs in a frame of its own, which a picture cannot show: its place is kept, and says so.
  for (const frame of copy.querySelectorAll('iframe')) {
    const stand = doc.createElement('div');
    stand.className = 'widget';
    stand.setAttribute(
      'style',
      `${frame.getAttribute('style') ?? ''};display:grid;place-items:center;background:var(--muted);color:var(--muted-foreground);font-size:var(--text-xs)`,
    );
    stand.textContent = 'Live widget';
    frame.replaceWith(stand);
  }
  await inlineImages(copy, doc.baseURI, home, canvas.picture);

  const { width: w, height: h } = scene;
  const scale = exportScale(w, h);
  const out = { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)) };
  const markup =
    // Scaled by CSS inside the picture, not by the SVG's viewBox, which Safari ignores for what a foreignObject holds.
    `<svg xmlns="http://www.w3.org/2000/svg" width="${out.width}" height="${out.height}">` +
    `<foreignObject x="0" y="0" width="${out.width}" height="${out.height}">` +
    `<div xmlns="http://www.w3.org/1999/xhtml" class="x-html ${xmlAttr(html.cls)}" style="${xmlAttr(html.style)};width:${w}px;height:${h}px;transform:scale(${scale});transform-origin:0 0">` +
    `<style>${xmlText(fonts)}\n${xmlText(css)}</style>` +
    `<div class="x-body ${xmlAttr(body.cls)}" style="${xmlAttr(body.style)};position:relative;width:${w}px;height:${h}px;overflow:hidden">` +
    new XMLSerializer().serializeToString(copy) +
    `</div></div></foreignObject></svg>`;

  const image = new Image();
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(markup)}`;
  await image.decode();
  const picture = document.createElement('canvas');
  picture.width = out.width;
  picture.height = out.height;
  const g = picture.getContext('2d');
  if (!g) throw new Error('The picture was too big to draw');
  const paint = () => {
    g.fillStyle = scene.background;
    g.fillRect(0, 0, out.width, out.height);
    g.drawImage(image, 0, 0, out.width, out.height);
  };
  paint();
  // Safari can draw a picture before the images inside it are ready; drawing it again once they are fixes that.
  if (/AppleWebKit/.test(navigator.userAgent) && !/Chrome|Chromium|Edg/.test(navigator.userAgent)) {
    for (let i = 0; i < 3; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      paint();
    }
  }
  return { picture, scene };
}

/** Save the picture as a file of the format asked for, named for the board (src/lib/saveDownload.ts). */
export async function saveBoard(picture: HTMLCanvasElement, scene: ExportScene, format: ExportFormat, title: string) {
  return saveDownload(await exportFile(picture, scene, format, title), exportFileName(title, format));
}

/** The picture as a file of the format asked for. */
export async function exportFile(picture: HTMLCanvasElement, scene: ExportScene, format: ExportFormat, title: string) {
  if (format === 'png') {
    return new Promise<Blob>((resolve, reject) =>
      picture.toBlob((b) => (b ? resolve(b) : reject(new Error('The picture was too big to save'))), 'image/png'),
    );
  }
  const { width: w, height: h } = picture;
  const rgba = picture.getContext('2d')!.getImageData(0, 0, w, h).data;
  const rgb = new Uint8Array(w * h * 3);
  for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
    rgb[j] = rgba[i];
    rgb[j + 1] = rgba[i + 1];
    rgb[j + 2] = rgba[i + 2];
  }
  return imagePdf({ rgb, pixelsWide: w, pixelsHigh: h, ...pdfPage(scene.width, scene.height), title });
}
