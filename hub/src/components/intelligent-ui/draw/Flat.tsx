import { outline } from './dots';
import { linesOf, type Drawing } from './shape';

/** A drawing in one flat colour, for a theme with no print. It is as large as a print's: 128 units each way from its middle. */
export function Flat({ drawing, box = '-128 -128 256 256', className }: { drawing: Drawing; box?: string; className?: string }) {
  const lines = linesOf(drawing);
  return (
    <svg viewBox={box} className={className} aria-hidden>
      {lines ? (
        <path d={outline(lines)} fillRule="evenodd" />
      ) : (
        <text textAnchor="middle" y={62}>
          {typeof drawing === 'string' && drawing}
        </text>
      )}
    </svg>
  );
}
