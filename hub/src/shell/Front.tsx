import { useDeferredValue, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useIsMobile } from '@/hooks/use-mobile';
import { cn } from '@/lib/utils';
import { usePrintLevel } from '@/theme/useLook';
import { door } from '@/world/places';
import type { Project } from '@/world/stage';
import { useScene } from '@/world/useScene';
import { inDesktopWindow } from './locality';
import './front-door.css';

/* The front door: every page a person meets before the app itself, or when a page is not there. Words on the left, the print on the
   right, or above them on a phone. In a theme without art the words stand alone in the middle. */

type FrontProps = {
  children?: ReactNode;
  /** What the print draws: a drawing we have, or any one character. Without one it is the mark, whatever a theme has put in its place. */
  shape?: string;
  /** The project these words are about. Its colour is the ground. */
  project?: Project | null;
  /** `ask`: one question with a large answer. `form`: a page with more to read or fill in. */
  kind?: 'ask' | 'form';
  /** Inside the app, beside the sidebar. */
  inside?: boolean;
  className?: string;
};

/** Something without a name yet has the mark, and most of these pages lead to one. */
const THE_MARK = [''];

export function Front({ children, project, shape = project ? undefined : 'mark', kind, inside, className }: FrontProps) {
  const words = useRef<HTMLDivElement>(null);
  const top = useTop(words);
  const place = useMemo(() => door(top), [top]);
  // What was typed or chosen shows first, and the print follows in a frame of its own.
  useScene({ place, shape: useDeferredValue(shape), project: useDeferredValue(project), art: true, soon: THE_MARK });
  // The large answer of a page has the focus. By hand, as `autoFocus` is spent on a page that is drawn before it is shown, and in the
  // page's next frame, as giving it lays the page out.
  useLayoutEffect(() => {
    const next = requestAnimationFrame(() => words.current?.querySelector<HTMLElement>('.front-big')?.focus());
    return () => cancelAnimationFrame(next);
  }, []);
  const plain = usePrintLevel() === 'off';
  const Words = inside ? 'div' : 'main';
  return (
    <div
      // Signing in, joining, and what an AI asks for. No theme touches them beyond its colours.
      data-guard={!inside || undefined}
      className="front"
      data-slot="front"
      data-kind={kind}
      data-inside={inside || undefined}
      data-surface={plain ? 'page' : 'frame'}
      data-ui-density="window"
    >
      {!inside && inDesktopWindow() && <div data-tauri-drag-region aria-hidden className="front-drag" />}
      <Words ref={words} className={cn('front-words', className)}>
        {children}
      </Words>
    </div>
  );
}

/** How far down the words begin on a phone, so the print can end above them. */
function useTop(words: React.RefObject<HTMLElement | null>) {
  const phone = useIsMobile();
  const [top, setTop] = useState(0);
  useLayoutEffect(() => {
    const box = words.current;
    if (!phone || !box) return;
    const measure = () => {
      const first = box.firstElementChild;
      if (first instanceof HTMLElement) setTop(Math.round(first.offsetTop));
    };
    // The words stand on the bottom edge: one more line under them moves the first one up, and the box itself keeps its size.
    const sizes = new ResizeObserver(measure);
    const watch = () => [box, ...box.children].forEach((part) => sizes.observe(part));
    const parts = new MutationObserver(watch);
    parts.observe(box, { childList: true });
    watch();
    measure();
    return () => {
      sizes.disconnect();
      parts.disconnect();
    };
  }, [words, phone]);
  return phone ? top : 0;
}

/** What a page of the front door says first, with the lit full stop. A few words are as large as they go; more of them are smaller. */
export function FrontTitle({
  children,
  stop = '.',
  ...props
}: { children: ReactNode; stop?: string } & React.ComponentProps<'h1'>) {
  return (
    <h1 data-long={typeof children !== 'string' || children.length > 14 || undefined} {...props}>
      {children}
      <i>{stop}</i>
    </h1>
  );
}

/** A page that says one thing: what happened, what to do about it, and the way on. */
export function FrontNote({
  title,
  children,
  action,
  more,
  alert,
  ...front
}: { title: string; action?: ReactNode; more?: ReactNode; alert?: boolean } & FrontProps) {
  return (
    <Front {...front}>
      <FrontTitle>{alert ? <span role="alert">{title}</span> : title}</FrontTitle>
      {children && <p>{children}</p>}
      {action && <div className="front-acts">{action}</div>}
      {more}
    </Front>
  );
}
