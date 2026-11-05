import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { fitPreview, previewCards, previewDots, previewMarkup } from '@/boards/previewLayout';

/* The board as boxes over the canvas's frame until the canvas is ready (KOB-83): src/boards/previewLayout.ts. */

function readStored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** Over the canvas's frame until the canvas is ready; it draws nothing a person can use, so nothing reaches it. */
export function BoardPreview({ boardId, board, readonly }: { boardId: string; board: string; readonly: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  // The canvas's own records, in this origin's storage (store-embed.js): the sizes it measured and whether its panel is open.
  const cards = useMemo(() => previewCards(board, readStored(`atlas.canvas.${boardId}.sizes.json`)), [board, boardId]);
  useLayoutEffect(() => {
    const el = box.current;
    if (el) setSize({ width: el.clientWidth, height: el.clientHeight });
  }, []);
  const camera = useMemo(() => {
    if (!size) return null;
    let sideOpen = false;
    try {
      sideOpen = (JSON.parse(readStored('atlas.canvas.settings') ?? '{}') as { side?: string }).side === 'open';
    } catch {
      sideOpen = false;
    }
    return fitPreview(cards, { ...size, readonly, sideOpen, coarse: window.matchMedia('(pointer: coarse)').matches });
  }, [cards, size, readonly]);
  const markup = useMemo(() => previewMarkup(cards), [cards]);

  return (
    <div
      ref={box}
      data-board-preview=""
      aria-hidden
      className="pointer-events-none absolute inset-0 overflow-hidden bg-background"
      style={camera ? previewDots(camera) : undefined}
    >
      {camera && (
        <svg className="absolute inset-0 size-full">
          <g
            transform={`translate(${camera.x} ${camera.y}) scale(${camera.z})`}
            dangerouslySetInnerHTML={{ __html: markup }}
          />
        </svg>
      )}
    </div>
  );
}
