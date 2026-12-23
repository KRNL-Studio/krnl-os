import { paintLayout, readLayout } from './shell/layout';
import { sayFailed } from './startFailed';
import { installChunkReload, offline, reloadForUpdate } from '@/lib/chunkReload';
import { chunkLine } from '@/shell/chunkLine';
import { watchRouteRise } from '@/lib/rise';
import { visiblePages } from '@/lib/legal';
import './index.css';
import './mobile.css';
import './krnl-ui.css';
import './shell/frame.css';
import './shell/workspace-rail.css';
import './shell/path-bar.css';
import './shell/phone-bar.css';
// Set the layout before loading the React entry point.
paintLayout(readLayout());

// Even React or one of its dependencies may be the missing file.
function startupFailed() {
  const said = sayFailed();
  if (!said) return;
  const { message, button } = said;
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
// Public documents need no session probe. The home page has its own HTML file (home.html).
const path = window.location.pathname.replace(/\/+$/, '').toLowerCase();
const documentPage = visiblePages.find((page) => path === `/${page.slug}`);
if (path === '/support' && window.location.hash) {
  const code = window.location.hash.slice(1);
  window.history.replaceState(null, '', '/support');
  import('./supportVisit').then((m) => m.startVisit(code)).catch(startupFailed);
} else if (documentPage) {
  import('./startLegal').then((m) => m.startLegal(documentPage.slug)).catch(startupFailed);
} else {
  import('./boot').then((m) => m.boot()).catch(startupFailed);
}
