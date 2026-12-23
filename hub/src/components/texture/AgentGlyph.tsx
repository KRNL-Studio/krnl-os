import { cn } from '@/lib/utils';
import './texture.css';

/**
 * The agent glyph (docs/design/kernel-ui-spec.md 5.7 a): a 14 px box of 4 x 4 cells, 3 px each, lit in rings round
 * its top right corner, so an agent at work looks like KRNL and not like a spinner.
 *
 * Running steps its lit ring at 4 fps with CSS keyframes (texture.css), no JS timer. Waiting, done and failed are
 * the still frame. Reduced motion is the still frame too. The cells that are not lit stay faintly visible so the
 * glyph keeps its square. Never orange.
 */
export type AgentGlyphState = 'running' | 'waiting' | 'done' | 'failed';

export type AgentGlyphProps = { state: AgentGlyphState; className?: string; label?: string };

const CELL = 3;
/** 4 cells of 3 px and 3 gaps of 0.67 px fill the 14 px box. */
const PITCH = (14 - CELL) / 3;

const CELLS = Array.from({ length: 16 }, (_, n) => {
  const i = n % 4;
  const j = Math.floor(n / 4);
  // Rings round a point beyond the top right corner.
  return { i, j, q: Math.round(Math.hypot(i - 4, j + 1)) };
});

const TONE: Record<AgentGlyphState, string> = {
  running: 'text-area-agents',
  waiting: 'text-area-agents',
  done: 'text-area-agents',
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
      className={cn('agent-glyph shrink-0', TONE[state], className)}
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      {CELLS.map(({ i, j, q }) => (
        <rect key={`${i}-${j}`} data-ring={q % 3} x={i * PITCH} y={j * PITCH} width={CELL} height={CELL} fill="currentColor" />
      ))}
    </svg>
  );
}
