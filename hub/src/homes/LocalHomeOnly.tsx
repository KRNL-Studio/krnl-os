import { useEffect, type ReactNode } from 'react';
import { useHomesContext } from './context';
import { LOCAL_HOME_ID } from './types';

/** A page only the Local home shows (localOnly.ts): inside a remote home it is never rendered, so it sends
 *  that home nothing, and the window opens Local again at the same address. */
export function LocalHomeOnly({ children }: { children: ReactNode }) {
  const homes = useHomesContext();
  const remote = !!homes && homes.home.id !== LOCAL_HOME_ID;
  useEffect(() => {
    if (remote) homes.registry.setActive(LOCAL_HOME_ID);
  }, [remote, homes]);
  return remote ? null : children;
}
