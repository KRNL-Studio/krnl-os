import { useCallback } from 'react';
import { useNavigate } from 'react-router';
import { openPlace, useHomesContext } from '@/homes/context';
import type { HomeRegistry } from '@/homes/registry';
import { inDesktopWindow } from '@/shell/locality';

/** Go to a page of a space on another server. The desktop app opens it as a home if it has it, and in the browser if not. */
export function goTo(url: string, homes?: HomeRegistry) {
  if (!inDesktopWindow()) return window.location.assign(url);
  const { origin, pathname, search, hash } = new URL(url);
  const home = homes?.list().find((h) => h.endpointUrl === origin);
  if (home) openPlace(homes!, home.id, pathname + search + hash);
  else window.open(url, '_blank', 'noopener');
}

/** Go to a page of any of the person's spaces, on this server or another. */
export function useGoTo() {
  const navigate = useNavigate();
  const homes = useHomesContext()?.registry;
  return useCallback((to: string) => (to.startsWith('/') ? void navigate(to) : goTo(to, homes)), [navigate, homes]);
}
