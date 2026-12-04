import { cn } from '@/lib/utils';

/**
 * The agent glyph (docs/design/kernel-ui-spec.md 5.7 a): a 14 px box of 4 x 4 cells, 3 px each, lit in rings round
 * the same top-right origin as the texture. Never orange.
 *
 * Contract from wave 2.0: the props and the still frame are final. Wave 2g adds the 4 fps step for 'running' and
 * the reduced-motion rule.
 */
export type AgentGlyphState = 'running' | 'waiting' | 'done' | 'failed';

export type AgentGlyphProps = { state: AgentGlyphState; className?: string; label?: string };

const CELL = 3;
/** 4 cells of 3 px and 3 gaps of 0.67 px fill the 14 px box. */
const PITCH = (14 - CELL) / 3;
/** Each cell with its ring index round (4, -1). */
const CELLS = Array.from({ length: 16 }, (_, n) => {
  const i = n % 4;
  const j = Math.floor(n / 4);
  return { i, j, q: Math.round(Math.hypot(i - 4, j + 1)) };
});

const TONE: Record<AgentGlyphState, string> = {
  running: 'text-muted-foreground',
  waiting: 'text-foreground',
  done: 'text-subtle-foreground',
  failed: 'text-danger-fg',
};

export function AgentGlyph({ state, className, label }: AgentGlyphProps) {
  return (
    <svg
      data-agent-glyph={state}
      viewBox="0 0 14 14"
      width={14}
      height={14}
      shapeRendering="crispEdges"
      className={cn('shrink-0', TONE[state], className)}
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      {CELLS.filter(({ q }) => q % 3 === 0).map(({ i, j }) => (
        <rect key={`${i}-${j}`} x={i * PITCH} y={j * PITCH} width={CELL} height={CELL} fill="currentColor" />
      ))}
    </svg>
  );
}
