import { createRoot } from 'react-dom/client';
import { installChunkReload, reloadForUpdate } from '@/lib/chunkReload';
import { watchRouteRise } from '@/lib/rise';
import { hasSession } from '@/lib/session';
import { Landing } from '@/pages/Landing';
import { HomeAway, UpdatedScreen } from '@/shell/HomeAway';
import { pageAnswers } from '@/shell/pageAnswers';
import './index.css';
import './mobile.css';

// A visitor at "/" with no session gets the landing page and nothing else: no auth client, no
// Convex, no router. Everything else (and anyone who was signed in) loads the app, which is a
// separate chunk. The landing page's own links are plain <a href>s, so signing in is a full load.
installChunkReload();
watchRouteRise();
const root = document.getElementById('root')!;
if (window.location.pathname === '/' && !hasSession()) {
  createRoot(root).render(<Landing />);
  // Start fetching the app the moment someone reaches for "Sign in", so the next page is quick.
  const warm = (e: Event) => {
    if ((e.target as Element | null)?.closest?.('a[href="/signin"]')) {
      void import('./boot');
      document.removeEventListener('pointerover', warm);
      document.removeEventListener('focusin', warm);
    }
  };
  document.addEventListener('pointerover', warm, { passive: true });
  document.addEventListener('focusin', warm);
} else {
  import('./boot').then(
    (m) => m.boot(),
    async () => {
      // The app's first file failed. After a deploy this reloads at once. When the home is not answering, the
      // window says so (from this first script, as the app cannot load) and reloads once it answers. When it
      // answers but this tab already reloaded for an update in the last minute, it offers the reload.
      const reloading = reloadForUpdate();
      if (!(await pageAnswers())) createRoot(root).render(<HomeAway />);
      else if (!reloading) createRoot(root).render(<UpdatedScreen />);
    },
  );
}
