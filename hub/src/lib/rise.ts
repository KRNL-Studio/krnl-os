/**
 * Content rises in once per route visit (`.animate-rise` in src/index.css), not every time a container mounts.
 * For a short window after the path changes, the root carries `data-rise`, and only then does `.animate-rise`
 * animate. A tab switch or a refetch that remounts a container later shows it at once.
 */
export const RISE_WINDOW_MS = 600;

export function watchRouteRise(win: Window = window): () => void {
  const root = win.document.documentElement;
  let path = win.location.pathname;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const mark = () => {
    root.setAttribute('data-rise', '');
    clearTimeout(timer);
    timer = setTimeout(() => root.removeAttribute('data-rise'), RISE_WINDOW_MS);
  };
  const check = () => {
    const next = win.location.pathname;
    if (next === path) return;
    path = next;
    mark();
  };
  // The router moves with pushState and replaceState, which fire no event of their own.
  const history = win.history;
  const originals = { pushState: history.pushState.bind(history), replaceState: history.replaceState.bind(history) };
  for (const name of ['pushState', 'replaceState'] as const) {
    history[name] = (...args: Parameters<History['pushState']>) => {
      originals[name](...args);
      check();
    };
  }
  win.addEventListener('popstate', check);
  mark();
  return () => {
    history.pushState = originals.pushState;
    history.replaceState = originals.replaceState;
    win.removeEventListener('popstate', check);
    clearTimeout(timer);
    root.removeAttribute('data-rise');
  };
}
