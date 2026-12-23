import { memo, useEffect, useRef } from 'react';
import { part, place, rest } from '@/print';
import { usePrint } from '@/print/react';
import { visiblePages } from '@/lib/legal';
import { useHome } from './home';
import { Mark } from './icons';
import { LINKS } from './links';
import { Still } from './stills';
import { trialLine } from './words';

const FOOTER = [
  { label: 'Docs', href: LINKS.docs },
  { label: 'Source', href: LINKS.source },
  ...visiblePages
    .filter(({ slug }) => !slug.startsWith('docs'))
    .map(({ slug, label }) => ({ label, href: `/${slug}` })),
];

/** The print again, coming together as you arrive. */
export const End = memo(function End() {
  const { live, loop, colours, theme } = useHome();
  const section = useRef<HTMLElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const pointer = useRef<{ x: number; y: number } | null>(null);

  const { wake } = usePrint(
    loop,
    host,
    'mark',
    (print, tick) => {
      const { width, height } = print;
      const { top } = tick.at(section.current!);
      const { inks, turning } = colours.at(tick.now);
      const { phone, zoom, cell, spread } = place(width, height);
      const { x, y } = pointer.current ?? { x: -999, y: -999 };
      const live = print.draw(
        rest(inks, {
          width,
          height,
          time: tick.time,
          reveal: part(tick.scroll + tick.height - top, 0, height),
          light: [x, y - (top - tick.scroll)],
          lens: 0.9,
          at: phone ? [0.5, 0.3] : [0.812, 0.4],
          zoom: zoom * 1.12,
          cell,
          spread,
          heat: 1.05,
          floor: phone ? [height * 0.42, height * 0.6] : [height * 0.56, height * 0.88],
        }),
      );
      return turning || (live && 'drift');
    },
    { follow: true },
  );
  useEffect(wake, [wake, theme]);

  return (
    <section
      id="end"
      ref={section}
      className="end"
      onPointerMove={(e) => {
        pointer.current = { x: e.clientX, y: e.clientY };
        wake();
      }}
    >
      <div ref={host} className="print" aria-hidden="true">
        <Still of="end" />
      </div>
      <div className="wrap">
        <h2>
          Bring it all back
          <br />
          to one place<i>.</i>
        </h2>
        <div className="acts">
          <a className="btn" href={LINKS.start}>
            Start free
          </a>
          <small>{trialLine(live)}</small>
        </div>
      </div>
      <footer className="wrap">
        <a className="brand" href="#hero">
          <Mark />
          <span>KRNL OS</span>
        </a>
        <nav aria-label="Footer">
          <a className="signin" href={LINKS.signIn}>
            Sign in
          </a>
          {FOOTER.map(({ label, href }) => (
            <a key={href} href={href}>
              {label}
            </a>
          ))}
        </nav>
        <a href={LINKS.studio}>Made by KRNL Studio</a>
      </footer>
    </section>
  );
});
