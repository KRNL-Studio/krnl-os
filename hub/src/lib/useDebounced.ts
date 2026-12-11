import { useEffect, useState } from 'react';

/**
 * `value` once it has stayed the same for `ms`: a search box asks the server once the typing pauses, not on every
 * key. The first value is returned at once.
 */
export function useDebounced<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    if (Object.is(value, settled)) return;
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, settled, ms]);
  return settled;
}
