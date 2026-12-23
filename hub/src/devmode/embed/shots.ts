/* Screenshots of the page and the pinned element, drawn from the page itself (modern-screenshot), so
   no permission prompt. What was typed into form fields is blanked out, and so is anything marked
   data-krnl-mask. Drawn, not captured: canvas, video and some cross-origin images may come out
   blank, and sticky headers sit where they started rather than where they stuck. */
import { light } from '../../theme/builtins';
import { domToCanvas } from 'modern-screenshot';
import type { Shot } from './protocol';

const MAX_BYTES = 8 * 1024 * 1024;
const PLAIN = new Set(['button', 'submit', 'reset', 'checkbox', 'radio', 'range', 'color', 'image', 'file', 'hidden']);
const dots = (s: string) => (s ? '•'.repeat(Math.min(s.length, 12)) : '');

/** Blanks what someone typed, in the copy of the page being drawn (never the page itself). */
function mask(root: Node, colour: string) {
  if (!(root instanceof Element)) return;
  for (const el of root.querySelectorAll(
    'input, textarea, [contenteditable=""], [contenteditable="true"], [data-krnl-mask]',
  )) {
    if (el.matches('[data-krnl-mask]')) {
      (el as HTMLElement).replaceChildren();
      (el as HTMLElement).style.background = colour;
    } else if (el instanceof HTMLInputElement) {
      if (PLAIN.has(el.type)) continue;
      el.value = dots(el.value);
      el.setAttribute('value', el.value);
    } else if (el instanceof HTMLTextAreaElement) {
      el.value = dots(el.value);
      el.textContent = el.value;
    } else if ((el as HTMLElement).isContentEditable || el.getAttribute('contenteditable') !== null) {
      (el as HTMLElement).textContent = dots((el as HTMLElement).textContent ?? '');
    }
  }
}

/** The copy is drawn shifted up and left by the scroll, and its fixed elements with it (the shift makes
 *  the page their frame of reference): move them back onto the screen. Only the outermost ones, as a
 *  moved element is in turn the frame for fixed elements inside it. */
function keepFixed(root: Node, x: number, y: number) {
  if (!(root instanceof Element) || (!x && !y)) return;
  const fixed = [...root.querySelectorAll<HTMLElement>('*')].filter((el) => el.style.position === 'fixed');
  for (const el of fixed) {
    if (fixed.some((f) => f !== el && f.contains(el))) continue;
    const t = el.style.transform;
    el.style.transform = `translate(${x}px, ${y}px)${t && t !== 'none' ? ` ${t}` : ''}`;
  }
}

const blobOf = (canvas: HTMLCanvasElement) =>
  new Promise<Blob | null>((resolve) => {
    try {
      canvas.toBlob(resolve, 'image/webp', 0.85);
    } catch {
      resolve(null);
    }
  });

const clamp = (n: number, lo: number, hi: number) => Math.min(Math.max(n, lo), Math.max(lo, hi));

/** The visible part of the page, and the element in its surroundings with a ring round it, cut from
 *  the same drawing. WebP where the browser can, PNG otherwise. */
export async function takeShots(el: Element, skip: HTMLElement): Promise<Shot[]> {
  // Dev mode runs on another site. Use its toolbar for the mark and mask,
  // and the site's own ground when it has one.
  const toolbar = getComputedStyle(skip);
  const maskColour = toolbar.getPropertyValue('--muted').trim() || light.values.page.text.faint;
  const mark = toolbar.getPropertyValue('--accent').trim() || light.values.page.actions.brand;
  const bg = getComputedStyle(document.body).backgroundColor;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  // Measured before drawing, which takes a moment: the page may scroll meanwhile.
  const r = el.getBoundingClientRect();
  const { scrollX, scrollY } = window;
  const page = await domToCanvas(document.documentElement, {
    filter: (n: Node) => n !== skip,
    onCloneNode: (root) => {
      mask(root, maskColour);
      keepFixed(root, scrollX, scrollY);
    },
    scale: Math.min(window.devicePixelRatio || 1, 2),
    backgroundColor: bg && bg !== 'rgba(0, 0, 0, 0)' ? bg : light.values.page.surfaces.bg,
    timeout: 4000,
    workerNumber: 0,
    width: vw,
    height: vh,
    style: { transform: `translate(${-scrollX}px, ${-scrollY}px)` },
  });
  const shots: Shot[] = [];
  const whole = await blobOf(page);
  if (whole) shots.push({ role: 'page', blob: whole });

  // An element filling most of the screen is already the page shot.
  if (r.width > 2 && r.height > 2 && r.width * r.height < vw * vh * 0.6 && r.bottom > 0 && r.top < vh) {
    const k = page.width / vw;
    // At 16:10, the shape the issue shows it in, so it fills its box rather than sitting in a strip.
    let w = Math.max(r.width + 48, 360);
    let h = Math.max(r.height + 48, 225);
    if (w / h > 1.6) h = w / 1.6;
    else w = h * 1.6;
    w = Math.min(vw, w);
    h = Math.min(vh, h);
    const x = clamp(r.left + r.width / 2 - w / 2, 0, vw - w);
    const y = clamp(r.top + r.height / 2 - h / 2, 0, vh - h);
    const crop = document.createElement('canvas');
    crop.width = Math.round(w * k);
    crop.height = Math.round(h * k);
    const ctx = crop.getContext('2d');
    if (ctx) {
      ctx.drawImage(page, x * k, y * k, w * k, h * k, 0, 0, crop.width, crop.height);
      ctx.strokeStyle = mark;
      ctx.lineWidth = 2 * k;
      ctx.strokeRect((r.left - x - 3) * k, (r.top - y - 3) * k, (r.width + 6) * k, (r.height + 6) * k);
      const part = await blobOf(crop);
      if (part) shots.push({ role: 'element', blob: part });
    }
  }
  return shots.filter((s) => s.blob.size > 0 && s.blob.size <= MAX_BYTES);
}
