import { Waypoints } from 'lucide-react';
import { cn } from '@/lib/utils';

/** A board drawn small: its first cards as boxes with their first words. */
export function BoardThumbnail({
  cards,
  className = 'mb-3 h-32',
}: {
  cards: { x: number; y: number; w: number; h: number; label: string }[];
  className?: string;
}) {
  if (!cards.length)
    return (
      <div className={cn('thumb-dots flex items-center justify-center rounded-lg', className)}>
        <Waypoints className="size-8 text-muted-foreground/60" aria-hidden />
      </div>
    );
  const minX = Math.min(...cards.map((c) => c.x));
  const minY = Math.min(...cards.map((c) => c.y));
  const maxX = Math.max(...cards.map((c) => c.x + c.w));
  const maxY = Math.max(...cards.map((c) => c.y + c.h));
  const width = Math.max(500, maxX - minX + 120);
  const height = Math.max(240, maxY - minY + 100);
  return (
    <svg
      className={cn('thumb-dots w-full rounded-lg', className)}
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
            rx="14"
            fill="var(--card)"
            stroke="var(--border)"
            strokeWidth="3"
          />
          <text x={card.x + 18} y={card.y + 36} fill="var(--foreground)" fontSize="20" fontWeight="600">
            {card.label}
          </text>
        </g>
      ))}
    </svg>
  );
}
