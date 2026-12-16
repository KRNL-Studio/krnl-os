import { useLayoutEffect, useState, type ReactNode } from 'react';
import { overflows } from './overflows';

/**
 * A code block or table in a message. It scrolls sideways when its content is wider than the message, and only then
 * is it a Tab stop, so a keyboard can scroll it; a short snippet or a narrow table is not. It is a named group, not a
 * region: a feed with two code blocks would otherwise hold two landmarks of one name (QH-19). No line says it scrolls
 * (spec 6.1): the cut edge and the scroll bar do. It is measured after layout, when its content changes, when the box is resized and once the fonts have loaded.
 */
export function Wide({ kind, children }: { kind: 'code' | 'table'; children: ReactNode }) {
  const [el, setEl] = useState<HTMLElement | null>(null);
  const [wide, setWide] = useState(false);
  useLayoutEffect(() => {
    if (!el) return;
    let live = true;
    const check = () => live && setWide(overflows(el));
    // The mono font can arrive after the first measure and widen a line.
    void document.fonts?.ready.then(check);
    if (typeof ResizeObserver === 'undefined') return () => void (live = false);
    const watch = new ResizeObserver(check);
    watch.observe(el);
    if (el.firstElementChild) watch.observe(el.firstElementChild);
    return () => {
      live = false;
      watch.disconnect();
    };
  }, [el]);
  // An edit can make a line longer without the box changing size: measure again when the content changes.
  useLayoutEffect(() => {
    if (!el) return;
    const check = () => setWide(overflows(el));
    check();
  }, [el, children]);
  const scroll = { tabIndex: wide ? 0 : undefined, role: 'group', 'aria-label': kind === 'code' ? 'Code block' : 'Table' };
  if (kind === 'code')
    return (
      <pre ref={setEl} {...scroll}>
        {children}
      </pre>
    );
  return (
    <div ref={setEl} className="scroll-box" {...scroll}>
      <table>{children}</table>
    </div>
  );
}
