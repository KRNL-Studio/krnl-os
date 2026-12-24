import { useLayoutEffect, useRef } from 'react';
import { ask, type Scene } from './stage';

/** Say what this page wants of the print while it is open. Leave out what the page has no wish about. `under` is the shell's own. */
export function useScene({ project, shape, place, art, still, soon, lamps }: Omit<Scene, 'room'>, under = false) {
  const wish = useRef<ReturnType<typeof ask> | null>(null);
  useLayoutEffect(() => {
    const next = { project, shape, place, art, still, soon, lamps };
    if (wish.current) wish.current.change(next);
    else wish.current = ask(next, under);
  }, [project, shape, place, art, still, soon, lamps, under]);
  useLayoutEffect(
    () => () => {
      wish.current?.drop();
      wish.current = null;
    },
    [],
  );
}
