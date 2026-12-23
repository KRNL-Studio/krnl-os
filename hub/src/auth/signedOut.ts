/* Someone signed out on purpose, in this tab or in another. From then on this page writes nothing of theirs down: not words whose save
   comes back refused, and not the theme that was being made when the page goes. */

/** When that last was, for the other tabs. It holds a time and nothing typed. */
const LAST = 'atlas.memoryForgotten';
let over = false;
const jobs: (() => void)[] = [];

export const signedOut = () => over;
/** What this tab has to forget by itself when the person signs out in another, which cannot reach it. */
export const onSignOutElsewhere = (job: () => void) => void jobs.push(job);

export function endEverywhere() {
  over = true;
  try {
    localStorage.setItem(LAST, String(Date.now()));
  } catch {
    /* Storage blocked: the others kept nothing either. */
  }
}
if (typeof window !== 'undefined')
  window.addEventListener('storage', (e) => {
    if (e.key !== LAST) return;
    over = true;
    jobs.forEach((job) => job());
  });
