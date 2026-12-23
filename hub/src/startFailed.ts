import { NOT_LOADED } from './shell/chunkLine';

/** The app could not start, because one of its own files is missing. The page says so and offers Reload. */
export function sayFailed() {
  const root = document.getElementById('root');
  // The home page is whole without its script.
  if (!root || root.childElementCount) return;
  const message = document.createElement('p');
  const button = document.createElement('button');
  message.textContent = NOT_LOADED;
  button.textContent = 'Reload';
  button.className = 'mt-4 rounded-md bg-secondary px-4 py-2';
  button.onclick = () => location.reload();
  root.className = 'flex min-h-dvh flex-col items-center justify-center text-sm text-foreground';
  // In the app the page has no paper under it yet, only the window's ground.
  if (document.documentElement.hasAttribute('data-frame')) root.dataset.surface = 'frame';
  root.setAttribute('role', 'alert');
  root.replaceChildren(message, button);
  return { message, button };
}

/** The app's first file, or one it cannot run without, may be the missing one. So this runs in the script in the page's head
 *  (src/theme/start.ts), and the browser tells it. */
export const watchStart = () =>
  window.addEventListener('error', ({ target }) => void (target instanceof HTMLScriptElement && target.type === 'module' && sayFailed()), true);
