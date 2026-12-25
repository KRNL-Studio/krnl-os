// Vite serves this as a blocking script so the web and desktop paint before React.
import { askGrantEarly } from '../lib/grant';
import { drawFrame } from '../shell/firstFrame';
import { watchStart } from '../startFailed';
import { paintOnStart } from './resolver';
import { wearAgain } from './worn';

watchStart();
const theme = paintOnStart(matchMedia('(prefers-color-scheme: dark)').matches);

const root = document.documentElement;

// In the app the window starts as the ground, not as a sheet of paper.
const inside = location.pathname.startsWith('/w/');
const local = (window as Window & { __KRNL_LOCAL__?: { platform?: string } }).__KRNL_LOCAL__;
if (!local && (inside || location.pathname === '/')) askGrantEarly();
// The desktop app opens on `/`, and goes to a page of its own from there.
root.toggleAttribute('data-frame', inside || (!!local && location.pathname === '/'));
if (inside) wearAgain(theme);

// The sidebar is there in the first frame too. This script runs in the head, before there is a body to put it in.
if (inside)
  new MutationObserver((_, watch) => {
    if (!document.body) return;
    watch.disconnect();
    drawFrame(location.pathname);
  }).observe(root, { childList: true });

// Leave room for the native window controls from the first paint.
if (local) {
  root.style.backgroundColor = 'var(--sidebar)';
  root.dataset.desktop = '';
  const p = local.platform;
  root.dataset.platform = p === 'macos' || p === 'windows' ? p : 'linux';
}
