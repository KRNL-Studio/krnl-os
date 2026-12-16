/**
 * A MutationObserver whose callback runs at most once per animation frame, however many mutations land in it.
 * For observers on `document.body`, where typing, menus and toasts anywhere in the app each make a batch of
 * mutations, and the callback only needs to see the page once it has settled. Returns the function that stops it.
 */
export function observeOncePerFrame(
  target: Node,
  options: MutationObserverInit,
  callback: () => void,
  frame: { request: (run: () => void) => number; cancel: (id: number) => void } = {
    request: (run) => requestAnimationFrame(run),
    cancel: (id) => cancelAnimationFrame(id),
  },
): () => void {
  let pending: number | null = null;
  const observer = new MutationObserver(() => {
    if (pending !== null) return;
    pending = frame.request(() => {
      pending = null;
      callback();
    });
  });
  observer.observe(target, options);
  return () => {
    observer.disconnect();
    if (pending !== null) frame.cancel(pending);
    pending = null;
  };
}
