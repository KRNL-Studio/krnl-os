import { memo, useId, useState } from 'react';
import { FACTS } from './facts';

/** The bar across the top can cover this much. */
const BAR = 76;

/** What was said, as a print. Shown when what one AI is told is what the next one reads. */
export const Memory = memo(function Memory() {
  const [picked, setPicked] = useState(0);
  const [gone, setGone] = useState<ReadonlySet<number>>(new Set());
  const [checked, setChecked] = useState<number | null>(null);
  const id = useId();
  const fact = FACTS[picked];
  const deleted = gone.has(picked);
  const pick = (i: number) => {
    setPicked(i);
    setChecked(null);
  };
  const turn = (on: boolean) => {
    const next = new Set(gone);
    if (on) next.add(picked);
    else next.delete(picked);
    setGone(next);
    setChecked(null);
  };
  return (
    <section id="memory" className="home-memory" data-ground="print">
      <div className="wrap two">
        <div className="words">
          <h2>
            It remembers
            <br />
            what you said<i>.</i>
          </h2>
          <p>
            Your AIs save how you like to work and what was decided. Every AI you connect reads it first. It’s yours to
            read, change or delete.
          </p>
          <div className="note" aria-live="polite">
            <small>
              {deleted
                ? 'Deleted. No AI will read it again.'
                : checked === picked
                  ? 'Checked by you just now.'
                  : `${fact.kind}. ${fact.who}, ${fact.when}.`}
            </small>
            <b>{fact.text}</b>
            <div className="picks">
              {deleted ? (
                <button key="back" type="button" onClick={() => turn(false)}>
                  Undo
                </button>
              ) : (
                <>
                  <button key="yes" type="button" onClick={() => setChecked(picked)}>
                    Still true
                  </button>
                  <button key="forget" type="button" onClick={() => turn(true)}>
                    Delete it
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
        <svg className="facts" viewBox="-6 18 208 200" role="group" aria-label="Things your AIs remember">
          {FACTS.map(({ text, d, size, you }, i) => (
            <g
              key={text}
              role="button"
              tabIndex={0}
              aria-label={gone.has(i) ? `${text}. Deleted` : text}
              aria-pressed={i === picked}
              data-you={you || undefined}
              data-gone={gone.has(i) || undefined}
              onClick={() => pick(i)}
              // Firefox does not scroll to a focused part of a drawing by itself.
              onFocus={(e) => {
                const { top, bottom } = e.currentTarget.getBoundingClientRect();
                if (e.currentTarget.matches(':focus-visible') && (top < BAR || bottom > window.innerHeight))
                  window.scrollBy({ top: (top + bottom - window.innerHeight) / 2, behavior: 'instant' });
              }}
              onKeyDown={(e) => {
                if (e.key !== 'Enter' && e.key !== ' ') return;
                e.preventDefault();
                pick(i);
              }}
            >
              <path id={`${id}${i}`} className="ghost" d={d} />
              <text dy="4.6" style={{ fontSize: `${size}px` }}>
                <textPath href={`#${id}${i}`}>{text}</textPath>
              </text>
              <path className="hit" d={d} />
            </g>
          ))}
        </svg>
      </div>
    </section>
  );
});
