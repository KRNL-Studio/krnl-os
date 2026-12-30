// The status page while a workspace waits for its payment or is being set up (ui/dashboard.rs). It asks for its status
// and shows itself again, once, when that has changed. It asks nothing while nobody looks at the tab.
const shown = document.getElementById('workspace-status').dataset.status;
const SOON = 5_000;
const LATER = 60_000;
let asked = 0;
let asking = false;
let timer;

async function look() {
  clearTimeout(timer);
  if (asking || document.hidden) return;
  asking = true;
  asked += 1;
  try {
    const answer = await fetch(location.pathname, {
      headers: { Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });
    // The sign-in has ended, or the workspace is gone. The page says which.
    const over = answer.status === 401 || answer.status === 404;
    if (over || (answer.ok && (await answer.json()).status !== shown)) {
      location.reload();
      return;
    }
  } catch {
    // The connection dropped, or KRNL Cloud is restarting. Ask again.
  }
  asking = false;
  if (!document.hidden) timer = setTimeout(look, asked < 120 ? SOON : LATER);
}

document.addEventListener('visibilitychange', look);
timer = setTimeout(look, SOON);
document.getElementById('automatic-update')?.removeAttribute('hidden');
