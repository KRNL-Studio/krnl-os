import { installChunkReload, offline, reloadForUpdate } from '@/lib/chunkReload';
import { chunkLine } from '@/shell/chunkLine';
import { watchRouteRise } from '@/lib/rise';
import { hasSession } from '@/lib/session';
import './index.css';
import './mobile.css';

// Even React or one of its dependencies may be the missing file.
function startupFailed() {
  const root = document.getElementById('root')!;
  const message = document.createElement('p');
  const button = document.createElement('button');
  button.textContent = 'Reload';
  button.className = 'mt-4 rounded-md bg-secondary px-4 py-2';
  button.onclick = () => location.reload();
  root.className = 'flex min-h-dvh flex-col items-center justify-center text-sm';
  root.setAttribute('role', 'alert');
  root.replaceChildren(message, button);
  let pending = true;
  function update() {
    const line = chunkLine(pending, !offline(), true);
    message.textContent = line.text;
    button.disabled = !line.reload;
  }
  window.addEventListener('online', update);
  window.addEventListener('offline', update);
  update();
  reloadForUpdate(() => {
    pending = false;
    update();
  });
}

installChunkReload();
watchRouteRise();
// The signed-out landing page needs no auth client, backend or router.
if (window.location.pathname === '/' && !hasSession()) {
  import('./startLanding').then((m) => m.startLanding()).catch(startupFailed);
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
  import('./boot').then((m) => m.boot()).catch(startupFailed);
}
