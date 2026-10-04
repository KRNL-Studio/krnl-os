import { useLayoutEffect, useRef, type RefObject } from 'react';

/** Follow incoming replies only at the bottom; preserve the reader's position when loading history. */
export function useFeedScroll(ref: RefObject<HTMLDivElement | null>, latest: string | undefined, count: number, paused = false) {
  const following = useRef(true);
  const previous = useRef({ latest, count, height: 0 });
  const onScroll = () => {
    const el = ref.current;
    if (el && !paused) following.current = el.scrollHeight - el.clientHeight - el.scrollTop < 64;
  };
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (paused) {
      previous.current = { latest, count, height: el.scrollHeight };
      return;
    }
    // A scroll event can still be queued when an incoming message renders.
    // Compare with the previous content height to recognise reaching the bottom.
    const addedLatest = latest !== previous.current.latest && count > previous.current.count;
    if (addedLatest && previous.current.height - el.clientHeight - el.scrollTop < 64) following.current = true;
    if (following.current) el.scrollTop = el.scrollHeight;
    else if (latest === previous.current.latest && count > previous.current.count) {
      el.scrollTop += el.scrollHeight - previous.current.height;
    }
    previous.current = { latest, count, height: el.scrollHeight };
  }, [ref, latest, count, paused]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const observer = new ResizeObserver(() => {
      if (following.current && !paused) el.scrollTop = el.scrollHeight;
      previous.current.height = el.scrollHeight;
    });
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  }, [ref, latest, count, paused]);
  return onScroll;
}
