import { useMemo } from 'react';
import { Link } from 'react-router';
import { headline } from './title';

/** What stands large on a cover: a project's name, or what an app has to say. It is the page's heading on the poster, and with `to` the
 *  way back to it in the band. `whole` keeps the heading on one line. `label` is what a screen reader says in its place. */
export function CoverName({ name, to, whole, label }: { name: string; to?: string; whole?: boolean; label?: string }) {
  const { lines, wide } = useMemo(() => (whole ? { lines: [name], wide: 0 } : headline(name)), [name, whole]);
  const stop = /[\p{L}\p{N}\p{M}]$/u.test(name) && <i aria-hidden>.</i>;
  if (to)
    return (
      <Link to={to} className="cover-name" data-fold="name" dir="auto">
        <span>
          {name}
          {stop}
        </span>
      </Link>
    );
  return (
    <h1
      className="cover-name"
      data-fold="name"
      data-lines={lines.length}
      dir="auto"
      aria-label={label}
      style={{ '--wide': wide, '--letters': Math.max(...lines.map((line) => line.length)), '--lines': lines.length } as React.CSSProperties}
    >
      {lines.map((line, i) => (
        <span key={i}>
          {line}
          {i < lines.length - 1 ? ' ' : stop}
        </span>
      ))}
    </h1>
  );
}
