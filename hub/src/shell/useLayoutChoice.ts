import { useSyncExternalStore } from 'react';
import { useIsMobile } from '@/hooks/use-mobile';
import { useRailWords } from '@/theme/useLook';
import { layoutKey, paintLayout, readLayout, resolveLayout } from './layout';

function subscribe(change: () => void) {
  const sync = (event: StorageEvent) => {
    if (event.key !== null && event.key !== layoutKey) return;
    paintLayout(readLayout());
    change();
  };
  window.addEventListener('storage', sync);
  window.addEventListener(layoutKey, change);
  return () => {
    window.removeEventListener('storage', sync);
    window.removeEventListener(layoutKey, change);
  };
}

export function useLayoutChoice() {
  return useSyncExternalStore(subscribe, () => resolveLayout({ device: document.documentElement.dataset.layout }));
}

/** In Tree the open project's sections stand under its name in the sidebar, while it shows words. Everywhere else they are tabs. */
export function useSidebarSections() {
  const { navigation } = useLayoutChoice();
  const words = useRailWords();
  return !useIsMobile() && navigation === 'tree' && words;
}
