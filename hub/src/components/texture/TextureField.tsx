import { useEffect, useRef, type CSSProperties } from 'react';
import { useTexture, type Texture } from '@/lib/texture';
import { cn } from '@/lib/utils';
import './texture.css';
import {
  cellSize,
  drawField,
  GRAIN_TILE,
  grainTile,
  layoutField,
  maskAt,
  parseInk,
  STEP_MS,
  stepState,
  type Field,
  type TextureSurface,
} from './ridge';

/**
 * The texture field (docs/design/kernel-ui-spec.md 5): broken fingerprint ridges in 3 px cells, on the Inbox band,
 * full-panel empties and the sidebar's foot in amber, and on first run and cold start in grey. Nowhere else. Canvas 2D, no worker, no WebGL, nothing fetched.
 *
 * It follows the per-device setting (None, Dither, Grain). None mounts nothing. Grain draws once. Dither drifts one
 * cell outwards every 1.6 s and draws nothing in between; it stops while the page is hidden, the window is blurred,
 * the field is off screen or motion is reduced, and stays still for good if redraws run slow.
 */
export type { TextureSurface };

export type TextureFieldProps = {
  /** Which composition and mask to use (5.2). */
  surface: TextureSurface;
  /** For 'empty': the y, in CSS px from the field's top, where the Empty line sits; the field fades out 160 px above. */
  clearFrom?: number;
  /** Overrides the viewer's setting. For the gallery only. */
  texture?: Texture;
  /** Draws one still frame whatever the motion setting. For the gallery and screenshots. */
  still?: boolean;
  className?: string;
  style?: CSSProperties;
};

/** Below this window width the panel surfaces are absent and chrome surfaces still (5.2, 5.4). */
const NARROW = 768;
/** Redraws over this budget, in ms, count towards the guard (5.4). */
const BUDGET_MS = 4;
const SLOW_LIMIT = 3;
/** Frame callbacks never come faster than this (5.4). */
const MIN_FRAME_MS = 1000 / 30;

/** After three slow redraws the field stays still for the rest of the session. */
let slowRedraws = 0;

const isChrome = (s: TextureSurface) => s === 'chrome' || s === 'cold';

function media(query: string): MediaQueryList | null {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(query) : null;
}

export function TextureField({ surface, clearFrom, texture: forced, still, className, style }: TextureFieldProps) {
  const [setting] = useTexture();
  const texture = forced ?? setting;
  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const host = wrap.current;
    const el = canvas.current;
    if (!host || !el || texture === 'none') return;
    const ctx = el.getContext('2d');
    if (!ctx) return;

    let field: Field | null = null;
    let image: ImageData | null = null;
    let pixels: Uint32Array | null = null;
    let lit: Uint8Array | null = null;
    let ink = 0;
    let inkRgb: [number, number, number] = [128, 128, 128];
    let step = 0;
    let drawn = -1;
    let timer = 0;
    let frame = 0;
    let lastFrame = 0;
    let resizeTimer = 0;
    let visible = true;
    /** The size and scale of the last layout, so the observer's first report (or a move) does not redraw. */
    let laidOut = '';
    let focused = typeof document === 'undefined' || document.hasFocus();
    const start = performance.now();
    const reduced = media('(prefers-reduced-motion: reduce)');
    const narrow = media(`(max-width: ${NARROW - 1}px)`);

    const readInk = () => {
      inkRgb = parseInk(getComputedStyle(host).getPropertyValue('--texture-ink'));
      // ImageData is RGBA in memory; a little-endian Uint32 view reads it as ABGR.
      ink = ((255 << 24) | (inkRgb[2] << 16) | (inkRgb[1] << 8) | inkRgb[0]) >>> 0;
    };

    const moving = () =>
      texture === 'dither' &&
      !still &&
      slowRedraws < SLOW_LIMIT &&
      !reduced?.matches &&
      !narrow?.matches &&
      !document.hidden &&
      visible &&
      focused;

    const hidden = () => !isChrome(surface) && !!narrow?.matches;

    /** Sizes the canvas to whole cells (or whole device pixels for grain), aligned to the device pixel grid. */
    const layout = () => {
      const rect = host.getBoundingClientRect();
      const k = window.devicePixelRatio || 1;
      laidOut = `${rect.width}x${rect.height}@${k}`;
      const width = rect.width;
      const height = surface === 'empty' && clearFrom !== undefined ? Math.min(rect.height, Math.max(0, clearFrom - 160)) : rect.height;
      // Shift by the wrapper's fractional device pixel so each cell starts on a pixel boundary.
      const shiftX = -((rect.left * k) % 1) / k;
      const shiftY = -((rect.top * k) % 1) / k;
      el.style.transform = `translate(${shiftX}px, ${shiftY}px)`;
      if (texture === 'grain') {
        const w = Math.ceil(width * k);
        const h = Math.ceil(height * k);
        el.width = w;
        el.height = h;
        el.style.width = `${w / k}px`;
        el.style.height = `${h / k}px`;
        paintGrain(ctx, { surface, width, height, clearTo: height }, k, inkRgb);
        return;
      }
      field = layoutField({ surface, width, height, k, clearTo: height });
      const cd = cellSize(k);
      el.width = Math.max(1, field.cols);
      el.height = Math.max(1, field.rows);
      el.style.width = `${(field.cols * cd) / k}px`;
      el.style.height = `${(field.rows * cd) / k}px`;
      image = ctx.createImageData(el.width, el.height);
      pixels = new Uint32Array(image.data.buffer);
      lit = new Uint8Array(field.cols * field.rows);
      drawn = -1;
      paint();
    };

    const paint = () => {
      if (!field || !image || !pixels || !lit) return;
      const t0 = performance.now();
      const { s, t } = stepState(field, step);
      drawField(field, s, t, lit);
      for (let n = 0; n < lit.length; n++) pixels[n] = lit[n] ? ink : 0;
      ctx.putImageData(image, 0, 0);
      drawn = step;
      if (performance.now() - t0 > BUDGET_MS) slowRedraws++;
    };

    const stop = () => {
      window.clearTimeout(timer);
      window.cancelAnimationFrame(frame);
      timer = 0;
      frame = 0;
    };

    /** Waits for the next step boundary, then draws on the next frame (never faster than 30 fps). */
    const schedule = () => {
      stop();
      if (!moving()) return;
      const elapsed = performance.now() - start;
      const wait = STEP_MS - (elapsed % STEP_MS);
      timer = window.setTimeout(() => {
        frame = window.requestAnimationFrame((now) => {
          if (now - lastFrame < MIN_FRAME_MS) return schedule();
          lastFrame = now;
          step = Math.floor((now - start) / STEP_MS);
          if (step !== drawn) paint();
          schedule();
        });
      }, wait);
    };

    const refresh = () => {
      if (moving()) schedule();
      else stop();
    };

    readInk();
    if (!hidden()) layout();

    const resized = new ResizeObserver(() => {
      window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        const rect = host.getBoundingClientRect();
        if (`${rect.width}x${rect.height}@${window.devicePixelRatio || 1}` === laidOut) return;
        if (!hidden()) layout();
      }, 100);
    });
    resized.observe(host);

    const seen = new IntersectionObserver((entries) => {
      visible = entries.some((e) => e.isIntersecting);
      refresh();
    });
    seen.observe(host);

    // The theme is a class on <html>: read the ink again and repaint when it changes.
    const themed = new MutationObserver(() => {
      readInk();
      if (texture === 'grain') layout();
      else paint();
    });
    themed.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-theme'] });

    const onFocus = () => {
      focused = true;
      refresh();
    };
    const onBlur = () => {
      focused = false;
      refresh();
    };
    const onNarrow = () => {
      if (!hidden()) layout();
      refresh();
    };
    // Moving the window to a screen with another pixel ratio changes the cell size but not the element's size.
    let scale: MediaQueryList | null = null;
    const onScale = () => {
      scale?.removeEventListener('change', onScale);
      scale = media(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
      scale?.addEventListener('change', onScale);
      if (laidOut && !hidden()) layout();
    };
    scale = media(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    scale?.addEventListener('change', onScale);
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('focus', onFocus);
    window.addEventListener('blur', onBlur);
    reduced?.addEventListener('change', refresh);
    narrow?.addEventListener('change', onNarrow);
    refresh();

    return () => {
      stop();
      window.clearTimeout(resizeTimer);
      resized.disconnect();
      seen.disconnect();
      themed.disconnect();
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('blur', onBlur);
      reduced?.removeEventListener('change', refresh);
      narrow?.removeEventListener('change', onNarrow);
      scale?.removeEventListener('change', onScale);
    };
  }, [surface, clearFrom, texture, still]);

  if (texture === 'none') return null;
  const opacity =
    texture === 'grain'
      ? 'var(--grain-opacity)'
      : surface === 'foot'
        ? 'var(--texture-opacity-foot)'
        : isChrome(surface)
          ? 'var(--texture-opacity-chrome)'
          : 'var(--texture-opacity)';
  return (
    <div
      ref={wrap}
      data-texture-field={surface}
      data-texture={texture}
      role="presentation"
      aria-hidden
      className={cn('texture-field', !isChrome(surface) && 'texture-field-panel', className)}
      style={{ pointerEvents: 'none', overflow: 'hidden', zIndex: 0, ...style }}
    >
      <canvas ref={canvas} className="block" style={{ opacity, imageRendering: 'pixelated', transformOrigin: '0 0' }} />
    </div>
  );
}

let grainCache: Uint8ClampedArray | null = null;

/** Grain (5.3.9): the hashed tile as a repeating pattern at one device pixel per pixel, then the mask over it. */
function paintGrain(ctx: CanvasRenderingContext2D, mask: Parameters<typeof maskAt>[0], k: number, ink: [number, number, number]) {
  const { width: w, height: h } = ctx.canvas;
  ctx.clearRect(0, 0, w, h);
  if (w === 0 || h === 0) return;
  grainCache ??= grainTile();
  const tile = document.createElement('canvas');
  tile.width = GRAIN_TILE;
  tile.height = GRAIN_TILE;
  const tctx = tile.getContext('2d');
  if (!tctx) return;
  const data = tctx.createImageData(GRAIN_TILE, GRAIN_TILE);
  for (let n = 0; n < grainCache.length; n++) {
    data.data[n * 4] = ink[0];
    data.data[n * 4 + 1] = ink[1];
    data.data[n * 4 + 2] = ink[2];
    data.data[n * 4 + 3] = grainCache[n];
  }
  tctx.putImageData(data, 0, 0);
  const pattern = ctx.createPattern(tile, 'repeat');
  if (!pattern) return;
  ctx.globalCompositeOperation = 'source-over';
  ctx.fillStyle = pattern;
  ctx.fillRect(0, 0, w, h);
  // The mask at cell resolution, stretched smoothly over the film.
  const cd = cellSize(k);
  const mw = Math.max(1, Math.ceil(w / cd));
  const mh = Math.max(1, Math.ceil(h / cd));
  const mcanvas = document.createElement('canvas');
  mcanvas.width = mw;
  mcanvas.height = mh;
  const mctx = mcanvas.getContext('2d');
  if (!mctx) return;
  const m = mctx.createImageData(mw, mh);
  const step = cd / k;
  for (let j = 0; j < mh; j++) {
    for (let i = 0; i < mw; i++) {
      m.data[(j * mw + i) * 4 + 3] = Math.round(255 * maskAt(mask, (i + 0.5) * step, (j + 0.5) * step));
    }
  }
  mctx.putImageData(m, 0, 0);
  ctx.globalCompositeOperation = 'destination-in';
  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(mcanvas, 0, 0, mw * cd, mh * cd);
  ctx.globalCompositeOperation = 'source-over';
}
