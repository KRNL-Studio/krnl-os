import { useEffect, useRef, useState } from 'react';

// The index only needs a preview query for a row while it is on screen.
export function useRowVisibility() {
  const ref = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    const row = ref.current?.closest('[data-slot=list-row]');
    if (!row || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting));
    observer.observe(row);
    return () => observer.disconnect();
  }, []);
  return { ref, visible };
}
