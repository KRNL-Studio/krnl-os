import { createRoot } from 'react-dom/client';
import { installChunkReload } from '@/lib/chunkReload';
import { ChunkFailure } from '@/shell/ChunkFailure';
import { watchRouteRise } from '@/lib/rise';
import { hasSession } from '@/lib/session';
import { Landing } from '@/pages/Landing';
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
      void import('./boot').catch(() => {});
      document.removeEventListener('pointerover', warm);
      document.removeEventListener('focusin', warm);
    }
  };
  document.addEventListener('pointerover', warm, { passive: true });
  document.addEventListener('focusin', warm);
} else {
  import('./boot').then(
    (m) => m.boot(),
    () => createRoot(root).render(<ChunkFailure fullPage />),
  );
}
