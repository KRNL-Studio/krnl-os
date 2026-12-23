import { memo } from 'react';
import { cn } from '@/lib/utils';
import './boards.css';

/** A board drawn small, on its dot grid: its first cards as boxes with their first words. An empty board is the grid. */
export const BoardThumbnail = memo(
  function BoardThumbnail({
    cards,
    className = 'h-35',
  }: {
    cards: { x: number; y: number; w: number; h: number; label: string }[];
    className?: string;
  }) {
    if (!cards.length) return <div data-slot="board-thumb" className={cn('board-thumb', className)} />;
    let minX = Infinity,
      minY = Infinity,
      maxX = -Infinity,
      maxY = -Infinity;
    for (const { x, y, w, h } of cards) {
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x + w);
      maxY = Math.max(maxY, y + h);
    }
    const width = Math.max(500, maxX - minX + 120);
    const height = Math.max(240, maxY - minY + 100);
    return (
      <svg
        data-slot="board-thumb"
        className={cn('board-thumb block w-full', className)}
        viewBox={`${(minX + maxX - width) / 2} ${(minY + maxY - height) / 2} ${width} ${height}`}
        preserveAspectRatio="xMidYMid meet"
        role="img"
        aria-label="Canvas card preview"
      >
        {cards.map((card, i) => (
          <g key={i}>
            <rect
              x={card.x}
              y={card.y}
              width={card.w}
              height={card.h}
              rx="var(--radius-2xl)"
              fill="var(--background)"
              stroke="var(--ring)"
              strokeWidth="3"
            />
            <svg x={card.x + 14} y={card.y + 10} width={Math.max(0, card.w - 28)} height={Math.max(0, card.h - 20)}>
              <text y="20" fill="var(--foreground)" className="text-md" fontWeight="500">
                {card.label}
              </text>
            </svg>
          </g>
        ))}
      </svg>
    );
  },
  (a, b) =>
    a.className === b.className &&
    a.cards.length === b.cards.length &&
    a.cards.every((card, i) => {
      const next = b.cards[i];
      return (
        card.x === next.x && card.y === next.y && card.w === next.w && card.h === next.h && card.label === next.label
      );
    }),
);
