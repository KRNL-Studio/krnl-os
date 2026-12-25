/** Run a job when the page has a moment, and after `latest` milliseconds at the longest. Safari has no idle callbacks, so there it
 *  waits a little instead. Returns a function that takes the job back. */
export function whenIdle(job: () => void, latest = 2000): () => void {
  if ('requestIdleCallback' in window) {
    const id = requestIdleCallback(job, { timeout: latest });
    return () => cancelIdleCallback(id);
  }
  const id = setTimeout(job, Math.min(latest, 120));
  return () => clearTimeout(id);
}

/** Run a job once the next frame is on the screen, so what a press changed shows before the work it leads to. */
export const afterPaint = (job: () => void) => void requestAnimationFrame(() => setTimeout(job));

/** The page that is open has its words, and nothing on it says it is still loading. */
export const settled = () =>
  !document.querySelector('[data-slot="page-loading"], [data-slot="skeleton"], [aria-busy="true"]');

/** Run a job once the page that is open has settled and has a moment. What the page is waiting for comes first. Returns a function
 *  that takes the job back. */
export function whenSettled(job: () => void, latest = 5000): () => void {
  let stop = () => {};
  const wait = () => {
    stop = whenIdle(() => {
      if (settled()) return job();
      const again = setTimeout(wait, 250);
      stop = () => clearTimeout(again);
    }, latest);
  };
  wait();
  return () => stop();
}
