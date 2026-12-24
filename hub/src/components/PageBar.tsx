import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { ChevronLeft } from 'lucide-react';
import { Link } from 'react-router';
import { Button } from '@/components/ui/button';
import { useIsMobile } from '@/hooks/use-mobile';
import { scrollerOf } from '@/lib/scrollerOf';
import { useTitleBar } from '@/shell/desktopWindow';
import { IndexBack } from '@/shell/Regions';
import { useTabName } from '@/shell/tabName';
import '@/theme/reading.css';
import './page-bar.css';

/** Whether something at the top of the page has gone under the bar. Before it is there at all, it counts as gone. */
function useGone(ref: RefObject<HTMLElement | null> | undefined, bar: RefObject<HTMLElement | null>, there: boolean) {
  const phone = useIsMobile();
  const [gone, setGone] = useState(false);
  useEffect(() => {
    const el = ref?.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    // What scrolls can stand under a project's cover, so this measures from the top of that, not of the window. The bar is inside it,
    // laid over it, or above it with nothing covered.
    const box = scrollerOf(el);
    const top = () => (box === document.documentElement ? 0 : box.getBoundingClientRect().top);
    const line = bar.current;
    const covered = !line ? 0 : box.contains(line) ? line.offsetHeight : Math.max(0, line.getBoundingClientRect().bottom - top());
    const seen = new IntersectionObserver(([entry]) => setGone(!entry.isIntersecting && entry.boundingClientRect.top < top() + covered), {
      root: box === document.documentElement ? null : box,
      rootMargin: `-${Math.round(covered)}px 0px 0px 0px`,
    });
    seen.observe(el);
    return () => seen.disconnect();
  }, [ref, bar, there, phone]);
  return !there || gone;
}

/** The quiet line over a page of words: the way back, the title once the big one has scrolled away, and the page's own tools. */
export function PageBar({ up, title, said, under, there = true, heading, children }: {
  up?: { label: string; to: string } | null;
  title?: ReactNode;
  /** A few words after the title. */
  said?: ReactNode;
  /** The big title this one stands in for. */
  under?: RefObject<HTMLElement | null>;
  /** False while the big title is not on the page yet, as in a channel whose start has not loaded. */
  there?: boolean;
  /** This is the page's heading, and the big title only repeats it. */
  heading?: boolean;
  children?: ReactNode;
}) {
  const { platform } = useTitleBar();
  const bar = useRef<HTMLElement>(null);
  const gone = useGone(under, bar, there);
  const Title = heading ? 'h1' : 'span';
  useTabName(typeof title === 'string' ? title : undefined);
  return (
    <header ref={bar} className="page-bar" data-scrolled={gone ? '' : undefined} data-tauri-drag-region={platform === 'macos' ? 'deep' : undefined}>
      {up ? (
        <Button variant="ghost" size="sm" className="page-bar-up" render={<Link to={up.to} />} nativeButton={false}>
          <ChevronLeft aria-hidden />
          <span>{up.label}</span>
        </Button>
      ) : (
        <IndexBack />
      )}
      <Title className="page-bar-title" aria-hidden={heading ? undefined : true} data-shown={gone || undefined}>
        {(gone || heading) && title}
        {gone && said && <small>{said}</small>}
      </Title>
      <div data-header-actions className="page-bar-tools">{children}</div>
    </header>
  );
}
