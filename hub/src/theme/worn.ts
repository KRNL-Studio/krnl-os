import type { Theme } from './contract';

/* What a theme's maker added that is written as CSS: letters, the plain rules that travel with a theme, and the CSS a person wrote for
   themselves. made/wear.ts works it out, and start.ts wears it again in the first frame of the next visit.

   A place with `data-guard` is one that no theme may touch beyond its colours: where someone signs in, answers an AI that asks for
   permission, invites, pays or deletes. */

/** The style sheets of the made theme that was worn last. */
export const WORN = 'atlas.theme.own.v1';
/** A theme that was being made when its maker closed. */
export const DRAFT = 'atlas.theme.draft';
/** The pictures of made themes, by their hash. */
export const PICTURES = 'krnl-theme-pictures';

export type Sheets = {
  /** Checked rule by rule. They are never about a guarded place, nor about anything round it. */
  rules: string;
  /** Anything at all, so it is off while a guarded place is on the page. */
  css: string;
};

const find = (id: string) => document.getElementById(id) as HTMLStyleElement | null;

function sheet(id: string, css: string) {
  // After the head, so it comes later than every style sheet the app loads there.
  const el = find(id) ?? document.documentElement.appendChild(Object.assign(document.createElement('style'), { id }));
  if (el.textContent !== css) el.textContent = css;
}

/** Switches someone's own CSS off while a guarded place is on the page. */
function look() {
  const own = find('krnl-own-css')!;
  const media = document.querySelector('[data-guard]') ? 'not all' : 'all';
  if (own.media !== media) own.media = media;
}

let watch: MutationObserver | undefined;
export function put({ rules, css }: Sheets) {
  sheet('krnl-own', rules);
  sheet('krnl-own-css', css);
  look();
  watch?.disconnect();
  if (!css) return;
  // It hears of a guarded place before the frame that shows it is drawn.
  watch = new MutationObserver(look);
  watch.observe(document.documentElement, { subtree: true, childList: true, attributeFilter: ['data-guard'] });
}

/** The theme on show at the start of a visit, as it was worn last. Only the app wears it, never the pages in front of it. */
export function wearAgain({ id, own }: Theme) {
  try {
    const last = own && (JSON.parse(localStorage.getItem(WORN) ?? 'null') as (Sheets & { id: string }) | null);
    if (last?.id === id) put(last);
  } catch {
    /* It is worked out again in a moment. */
  }
}

/** Someone signs out, and leaves nothing of the themes they made on this device. */
export async function forgetMade() {
  try {
    localStorage.removeItem(WORN);
    localStorage.removeItem(DRAFT);
    // A copy that the app kept until December 2026.
    localStorage.removeItem('atlas.theme.resolved.v1');
    await window.caches?.delete(PICTURES);
  } catch {
    /* Without storage nothing was kept. */
  }
}
