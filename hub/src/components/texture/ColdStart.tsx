import { useEffect, useRef, useState } from 'react';
import { Logo } from '@/shell/Logo';
import { MARK } from '@/shell/mark';
import { cn } from '@/lib/utils';
import { cellSize, revealOrder } from './ridge';
import { REVEAL_MS, revealBegan, revealed } from './reveal';
import { TextureField } from './TextureField';
import './texture.css';

/**
 * The cold-start screen (docs/design/kernel-ui-spec.md 5.7 b), the only full-window loading state: the chrome
 * ground, the texture as the viewer set it, and the 32 px mark built up through the same cells. The mark is
 * rasterised to 3 px cells and each cell lights as the front passes it, from the top right, over 600 ms; then the
 * vector mark crossfades in over 150 ms. With reduced motion the vector mark shows at once.
 */
const SIZE = 32;

const PLACE = /translate\(([-\d.]+) ([-\d.]+)\) scale\(([-\d.]+)\)/.exec(MARK.place);

/** Draws the mark at n x n device pixels, so each pixel is one cell's colour. */
function rasterise(n: number): ImageData | null {
  const c = document.createElement('canvas');
  c.width = n;
  c.height = n;
  const ctx = c.getContext('2d');
  if (!ctx || typeof Path2D === 'undefined' || !PLACE) return null;
  ctx.scale(n / 100, n / 100);
  ctx.fillStyle = MARK.tile;
  ctx.beginPath();
  if (typeof ctx.roundRect === 'function') ctx.roundRect(0, 0, 100, 100, MARK.radius);
  else ctx.rect(0, 0, 100, 100);
  ctx.fill();
  ctx.translate(Number(PLACE[1]), Number(PLACE[2]));
  ctx.scale(Number(PLACE[3]), Number(PLACE[3]));
  ctx.lineWidth = MARK.stroke;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = MARK.ridge;
  for (const d of MARK.ridges) ctx.stroke(new Path2D(d));
  ctx.strokeStyle = MARK.accent;
  ctx.stroke(new Path2D(MARK.accentRidge));
  ctx.fillStyle = MARK.accent;
  ctx.beginPath();
  ctx.arc(MARK.dot.cx, MARK.dot.cy, MARK.dot.r, 0, Math.PI * 2);
  ctx.fill();
  return ctx.getImageData(0, 0, n, n);
}

function prefersReducedMotion() {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function ColdStart({ label = 'Loading', className }: { label?: string; className?: string }) {
  const cells = useRef<HTMLCanvasElement>(null);
  const [whole, setWhole] = useState(() => prefersReducedMotion() || revealed());

  useEffect(() => {
    const el = cells.current;
    if (whole || !el) return;
    const k = window.devicePixelRatio || 1;
    const cd = cellSize(k);
    const n = Math.ceil((SIZE * k) / cd);
    const source = rasterise(n);
    const ctx = el.getContext('2d');
    if (!source || !ctx) {
      setWhole(true);
      return;
    }
    el.width = n;
    el.height = n;
    el.style.width = `${(n * cd) / k}px`;
    el.style.height = `${(n * cd) / k}px`;
    const order = revealOrder(n);
    const out = ctx.createImageData(n, n);
    const start = revealBegan();
    let frame = 0;
    let last = -1;
    const tick = (now: number) => {
      const progress = Math.min(1, (now - start) / REVEAL_MS);
      // Whole-cell steps: only repaint when the front has moved by a cell's worth.
      const front = Math.floor(progress * n * 1.5);
      if (front !== last) {
        last = front;
        const edge = front / (n * 1.5);
        for (let p = 0; p < order.length; p++) {
          const on = order[p] <= edge;
          out.data[p * 4] = source.data[p * 4];
          out.data[p * 4 + 1] = source.data[p * 4 + 1];
          out.data[p * 4 + 2] = source.data[p * 4 + 2];
          out.data[p * 4 + 3] = on ? source.data[p * 4 + 3] : 0;
        }
        ctx.putImageData(out, 0, 0);
      }
      if (progress < 1) frame = requestAnimationFrame(tick);
      else setWhole(true);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [whole]);

  return (
    <div className={cn('relative flex h-dvh items-center justify-center overflow-hidden bg-sidebar', className)} role="status" aria-live="polite">
      <TextureField surface="cold" className="absolute inset-0" />
      <div data-krnl-mark className="relative z-1 size-8">
        <canvas
          ref={cells}
          aria-hidden
          className={cn('cold-start-mark absolute top-0 right-0', whole ? 'opacity-0' : 'opacity-100')}
          style={{ imageRendering: 'pixelated' }}
        />
        <Logo className={cn('cold-start-mark absolute inset-0 size-8', whole ? 'opacity-100' : 'opacity-0')} />
      </div>
      <span className="sr-only">{label}…</span>
    </div>
  );
}
