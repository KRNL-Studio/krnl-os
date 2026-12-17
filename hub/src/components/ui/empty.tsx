import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react';
import { Link } from 'react-router';
import type { LucideIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { TextureField } from '@/components/texture/TextureField';
import { cn } from '@/lib/utils';
import { offsetInPanel } from './emptyAt';
import './states.css';

/**
 * An empty state is one line (docs/design/kernel-ui-spec.md 3.14): 13/400 text-2, centred in the space the content
 * would fill, with at most one action and an optional key hint. No title and no paragraph. The page's header,
 * filters and view switch stay.
 *
 * A full-panel empty (the default) carries the texture (5.2): the field covers the panel body from its top edge to
 * 160 px above the line, the full width of the panel, so it composes with its origin beyond the panel's top right
 * as every other field does. An empty inside a section passes `texture={false}`: it sits 96 px down, with no field.
 */
export type EmptyAction = {
  label: string;
  onClick?: () => void;
  href?: string;
  variant?: 'ghost' | 'attention';
  /** A 14 px leading icon, so a ghost action reads as a button and not as a second line of text. */
  icon?: LucideIcon;
};

export type EmptyProps = {
  line: string;
  /** A second line with a key hint, such as "Press C to add one". */
  hint?: ReactNode;
  action?: EmptyAction;
  /** Default true: a full-panel empty, with the texture. Pass false inside a section. */
  texture?: boolean;
  className?: string;
};

/** Where the field goes: the panel (the shell's inset, or a `data-texture-host` in the gallery). */
const PANEL = '[data-slot=sidebar-inset], [data-texture-host]';
/** Where the panel body starts: the page body, below the header and its chips row. */
const BODY = '[data-slot=page-body]';

type Box = { left: number; top: number; width: number; height: number };

/**
 * The field's box relative to the Empty: from the top of the page body to the line, across the whole panel. With no
 * page body (NotFound puts its Empty straight under the header) the field starts at the Empty's own top, so it never
 * sits under the header, where the header's ground would hide its densest corner. Pure, so the geometry is tested
 * without a layout engine.
 */
export function fieldBox(empty: DOMRect, line: DOMRect, panel: DOMRect, body: DOMRect | null): Box {
  const top = Math.max(panel.top, body?.top ?? empty.top);
  return {
    left: panel.left - empty.left,
    top: top - empty.top,
    width: panel.width,
    height: Math.max(0, line.top - top),
  };
}

const sameBox = (a: Box | null, b: Box) =>
  !!a && a.left === b.left && a.top === b.top && a.width === b.width && a.height === b.height;

/** Measures the field's box and keeps it current as the panel or the Empty changes size. */
function useFieldBox(on: boolean, root: RefObject<HTMLDivElement | null>, line: RefObject<HTMLParagraphElement | null>) {
  const [box, setBox] = useState<Box | null>(null);
  useLayoutEffect(() => {
    const el = root.current;
    const text = line.current;
    if (!on || !el || !text) return;
    const inPanel = el.closest<HTMLElement>(PANEL);
    const panel = inPanel ?? el.parentElement ?? el;
    const body = el.closest<HTMLElement>(BODY);
    const measure = () => {
      const own = el.getBoundingClientRect();
      const frame = panel.getBoundingClientRect();
      if (inPanel) el.style.setProperty('--empty-at', `${offsetInPanel(own, frame, inPanel.scrollTop)}px`);
      const next = fieldBox(own, text.getBoundingClientRect(), frame, body && panel.contains(body) ? body.getBoundingClientRect() : null);
      setBox((prev) => (sameBox(prev, next) ? prev : next));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    // The panel, the Empty, and everything above it in the panel: a filter row that wraps, a bar or a section that
    // arrives above it moves the Empty down without changing its size, and --empty-at would go stale.
    const watch = new ResizeObserver(measure);
    const ancestors: Element[] = [];
    for (let n = el.parentElement; n && n !== panel.parentElement; n = n.parentElement) ancestors.push(n);
    const follow = () => {
      watch.disconnect();
      watch.observe(panel);
      watch.observe(el);
      for (let n: Element | null = el; n && n !== panel; n = n.parentElement)
        for (let above = n.previousElementSibling; above; above = above.previousElementSibling) watch.observe(above);
    };
    follow();
    const arrivals = new MutationObserver(() => {
      follow();
      measure();
    });
    for (const n of ancestors) arrivals.observe(n, { childList: true });
    return () => {
      watch.disconnect();
      arrivals.disconnect();
    };
  }, [on, root, line]);
  return box;
}

export function Empty({ line, hint, action, texture = true, className }: EmptyProps) {
  const root = useRef<HTMLDivElement>(null);
  const lineRef = useRef<HTMLParagraphElement>(null);
  const box = useFieldBox(texture, root, lineRef);
  const style: CSSProperties = box
    ? { position: 'absolute', left: box.left, top: box.top, width: box.width, height: box.height }
    : { position: 'absolute', inset: 0 };
  return (
    <div
      ref={root}
      data-slot="empty"
      data-texture={texture ? '' : undefined}
      className={cn('relative flex flex-col items-center px-4 pb-16 text-center', texture ? 'empty-panel' : 'pt-24', className)}
    >
      {texture && <TextureField surface="empty" clearFrom={box?.height} style={style} />}
      <p ref={lineRef} className="relative z-1 text-sm text-muted-foreground">
        {line}
      </p>
      {hint && <p className="relative z-1 mt-1 text-xs text-subtle-foreground">{hint}</p>}
      {action && (
        <Button
          className="relative z-1 mt-4"
          size="sm"
          variant={action.variant ?? 'ghost'}
          onClick={action.onClick}
          render={action.href ? <Link to={action.href} /> : undefined}
        >
          {action.icon && <action.icon aria-hidden />}
          {action.label}
        </Button>
      )}
    </div>
  );
}
