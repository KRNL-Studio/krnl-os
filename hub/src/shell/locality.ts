import { useHomesContext } from '@/homes/context';
import { LOCAL_HOME_ID } from '@/homes/types';

/**
 * Where this workspace lives (docs/design/kernel-ui-spec.md 4.2). 'local' is the desktop window on its own core
 * with the Local home open: one person, so Invite, Members, guests, presence and Sign out are hidden. Everything
 * else (a remote home in the desktop window, a VPS, Cloud, os.krnl.studio and the legacy backend) is 'hosted'.
 */
export type Locality = 'local' | 'hosted';

/** The desktop window says it is one by carrying `__KRNL_LOCAL__`, for the Local home and remote homes alike. */
export function inDesktopWindow(): boolean {
  return typeof window !== 'undefined' && '__KRNL_LOCAL__' in window;
}

export function localityOf(homeId: string | undefined): Locality {
  return inDesktopWindow() && homeId === LOCAL_HOME_ID ? 'local' : 'hosted';
}

export function useLocality(): Locality {
  return localityOf(useHomesContext()?.home.id);
}
