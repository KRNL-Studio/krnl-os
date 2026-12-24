// Vite serves this as a blocking script so the web and desktop paint before React.
import { askFirst } from '../lib/firstAsk';
import { askGrantEarly } from '../lib/grant';
import { drawFrame, keptToday } from '../shell/firstFrame';
import { watchStart } from '../startFailed';
import { paintOnStart } from './resolver';
import { wearAgain } from './worn';

watchStart();

// In the app the window starts as the ground, not as a sheet of paper.
const inside = location.pathname.startsWith('/w/');
const local = (window as Window & { __KRNL_LOCAL__?: { platform?: string } }).__KRNL_LOCAL__;
// Before anything is drawn, as the answers are what takes longest.
const grant = !local && (inside || location.pathname === '/') ? askGrantEarly() : undefined;
if (grant) askFirst(grant, inside ? location.pathname : keptToday());

const theme = paintOnStart(matchMedia('(prefers-color-scheme: dark)').matches);
const root = document.documentElement;
root.toggleAttribute('data-frame', inside);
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
