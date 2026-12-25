/**
 * Run `tick` every `ms` for something the page shows, and only while the page can be seen. A window that is put away
 * keeps every frame it draws until it is shown again, so a clock nobody reads cost 20 MB on a chat page within a
 * minute. What was missed runs once, as soon as the page can be seen. Returns a function that stops it.
 */
export function everySeen(tick: () => void, ms: number): () => void {
  let missed = false;
  const timer = setInterval(() => {
    if (document.hidden) missed = true;
    else tick();
  }, ms);
  const seen = () => {
    if (document.hidden || !missed) return;
    missed = false;
    tick();
  };
  document.addEventListener('visibilitychange', seen);
  return () => {
    clearInterval(timer);
    document.removeEventListener('visibilitychange', seen);
  };
}
