import { useCallback, useLayoutEffect, useRef } from 'react';

/**
 * One function for as long as the component is on the page. A call runs the newest `fn`. Give it to a memoised child, which a new
 * function on every render would draw again. It is for what a person does, never for something worked out while rendering.
 */
export function useSteady<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const newest = useRef(fn);
  useLayoutEffect(() => {
    newest.current = fn;
  });
  return useCallback((...args: A) => newest.current(...args), []);
}
