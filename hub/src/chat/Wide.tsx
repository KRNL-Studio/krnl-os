import { useLayoutEffect, useState, type ReactNode } from 'react';
import { overflows } from './overflows';

/**
 * A code block or table in a message. The "Scroll … horizontally" line shows only while its content is wider than
 * the message, so a short snippet or a narrow table carries no hint. It is measured after layout and again when the
 * box is resized, so nothing shows before the first measure.
 */
export function Wide({ kind, children }: { kind: 'code' | 'table'; children: ReactNode }) {
  const [el, setEl] = useState<HTMLElement | null>(null);
  const [wide, setWide] = useState(false);
  useLayoutEffect(() => {
    if (!el) return;
    const check = () => setWide(overflows(el));
    check();
    if (typeof ResizeObserver === 'undefined') return;
    const watch = new ResizeObserver(check);
    watch.observe(el);
    if (el.firstElementChild) watch.observe(el.firstElementChild);
    return () => watch.disconnect();
  }, [el]);
  const hint = wide && <p className="scroll-hint">Scroll {kind} horizontally →</p>;
  if (kind === 'code')
    return (
      <div>
        <pre ref={setEl} tabIndex={0} role="region" aria-label="Code block">
          {children}
        </pre>
        {hint}
      </div>
    );
  return (
    <div>
      <div ref={setEl} className="scroll-box" tabIndex={0} role="region" aria-label="Table">
        <table>{children}</table>
      </div>
      {hint}
    </div>
  );
}
