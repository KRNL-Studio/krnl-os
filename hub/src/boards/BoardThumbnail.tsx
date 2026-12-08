import { cn } from '@/lib/utils';
import './boards.css';

/** A board drawn small, on its dot grid: its first cards as boxes with their first words. An empty board is the grid. */
export function BoardThumbnail({
  cards,
  className = 'h-35',
}: {
  cards: { x: number; y: number; w: number; h: number; label: string }[];
  className?: string;
}) {
  if (!cards.length) return <div data-slot="board-thumb" className={cn('board-thumb', className)} />;
  const minX = Math.min(...cards.map((c) => c.x));
  const minY = Math.min(...cards.map((c) => c.y));
  const maxX = Math.max(...cards.map((c) => c.x + c.w));
  const maxY = Math.max(...cards.map((c) => c.y + c.h));
  const width = Math.max(500, maxX - minX + 120);
  const height = Math.max(240, maxY - minY + 100);
  return (
    <svg
      data-slot="board-thumb"
      className={cn('board-thumb block w-full', className)}
      viewBox={`${minX - 60} ${minY - 50} ${width} ${height}`}
      preserveAspectRatio="xMidYMid meet"
      role="img"
      aria-label="Board card preview"
    >
      {cards.map((card, i) => (
        <g key={i}>
          <rect
            x={card.x}
            y={card.y}
            width={card.w}
            height={card.h}
            rx="12"
            fill="var(--card)"
            stroke="var(--border-strong)"
            strokeWidth="3"
          />
          <text x={card.x + 18} y={card.y + 36} fill="var(--muted-foreground)" fontSize="20" fontWeight="500">
            {card.label}
          </text>
        </g>
      ))}
    </svg>
  );
}
