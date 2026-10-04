import { useLayoutEffect, useRef } from 'react';

/** Follow incoming replies only at the bottom; preserve the reader's position when loading history. */
export function useFeedScroll(latest: string | undefined, count: number) {
  const ref = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const previous = useRef({ latest, count, height: 0 });
  const onScroll = () => {
    const el = ref.current;
    if (el) following.current = el.scrollHeight - el.clientHeight - el.scrollTop < 64;
  };
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (following.current) el.scrollTop = el.scrollHeight;
    else if (latest === previous.current.latest && count > previous.current.count) {
      el.scrollTop += el.scrollHeight - previous.current.height;
    }
    previous.current = { latest, count, height: el.scrollHeight };
  }, [latest, count]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const observer = new ResizeObserver(() => {
      if (following.current) el.scrollTop = el.scrollHeight;
      previous.current.height = el.scrollHeight;
    });
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  }, [latest, count]);
  return { ref, onScroll };
}
