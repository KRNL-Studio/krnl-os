import { memo, useLayoutEffect, useMemo, useRef, type RefObject } from 'react';
import { App } from './App';
import { Choices } from './Choices';
import { useHome } from './home';
import { THEME_NAMES, THEMES, type ThemeName } from './themes';

export type Density = 'compact' | 'regular' | 'roomy';

const DENSITIES = [
  { value: 'compact', label: 'Compact' },
  { value: 'regular', label: 'Regular' },
  { value: 'roomy', label: 'Roomy' },
] as const;

export type Glide = {
  /** Call it just before the change. */
  mark: () => void;
  /** Call it in a layout effect, just after. */
  play: () => void;
};

/** The rows glide to their new places when the density changes or one of them goes. Only their places are animated: a height that
 *  changes on every frame lays the panel out on every frame. */
function useGlide(section: RefObject<HTMLElement | null>): Glide {
  return useMemo(() => {
    const before = new Map<Element, number>();
    return {
      mark() {
        before.clear();
        if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
        for (const row of section.current!.querySelectorAll('.index h4, .index button, .rows div, .asks li, .now'))
          before.set(row, row.getBoundingClientRect().top);
      },
      play() {
        for (const row of before.keys()) for (const old of row.getAnimations()) old.cancel();
        const moves = [...before]
          .filter(([row]) => row.isConnected)
          .map(([row, top]) => [row, top - row.getBoundingClientRect().top] as const);
        before.clear();
        for (const [row, by] of moves)
          if (by)
            row.animate([{ transform: `translateY(${by}px)` }, { transform: 'none' }], {
              duration: 350,
              easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)',
            });
      },
    };
  }, [section]);
}

const SWATCHES = THEME_NAMES.map((name) => {
  const { label, frame, sheet, print } = THEMES[name];
  return {
    value: name,
    label: (
      <>
        <i style={{ '--a': frame, '--b': sheet, '--c': print } as React.CSSProperties} />
        {label}
      </>
    ),
  };
});

export const Inside = memo(function Inside({
  density,
  onTheme,
  onDensity,
}: {
  density: Density;
  onTheme: (name: ThemeName) => void;
  onDensity: (density: Density) => void;
}) {
  const { theme } = useHome();
  const section = useRef<HTMLElement>(null);
  const glide = useGlide(section);
  useLayoutEffect(() => glide.play(), [glide, density]);
  return (
    <section ref={section} id="inside" className="inside home-paper" data-ground="sheet">
      <div className="wrap">
        <div className="spread">
          <h2>
            Everything in
            <br />
            one place<i>.</i>
          </h2>
          <p>
            Chat, issues, docs, your inbox and your AIs share the same projects. Click around. Then pick a colour, and
            the whole page changes with it.
          </p>
        </div>
        <App glide={glide} />
        <div className="mix">
          <Choices label="Theme" className="swatches" choices={SWATCHES} value={theme} onPick={onTheme} />
          <Choices
            label="Density"
            choices={DENSITIES}
            value={density}
            onPick={(to) => {
              glide.mark();
              onDensity(to);
            }}
          />
        </div>
      </div>
    </section>
  );
});
