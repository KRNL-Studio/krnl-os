import { nativeBridge, type NativeBridge } from '@/homes/native';
import { activeHomeIsRemote } from '@/homes/active';
import { heldAwake, working, wroteIn } from '@/lib/awake';
import { settled } from '@/lib/idle';
import { awake, slept, writeDown, type Sleep, type Spot } from '@/lib/overSleep';
import { scene } from '@/world/stage';

/* On a Mac, the page of a window nobody has seen for a while ends, and its 150 to 250 MB with it. It writes down where it was, the
   app keeps a picture of it over the empty window, and the page starts again as soon as the window is seen (krnl-desktop
   src/asleep.rs). This decides when nothing would be lost, and puts everything back.

   A hidden page does nothing for anybody: no notice, sound or count comes from it, and the app itself runs the core, the AIs on
   this Mac and moves. What it is in the middle of holds it awake (src/lib/awake.ts). */

/** Long enough that somebody who was only away for a moment never waits for a page. What can be undone in it goes with it as well, and
 *  half an hour later nobody looks for that. */
const AFTER_MS = 30 * 60_000;
/** The same while the Mac is short of memory. Then the page's share is worth more than the second it takes to come back. */
const SHORT_MS = 60_000;
const LOOK_AGAIN_MS = 60_000;
/** A page that is not back by then is shown as it is, and so is one that has stood still for this many frames: what it was scrolled to
 *  may have gone since. */
const LONGEST_MS = 4_000;
const STILL = 40;

/** The pages that come back whole. A canvas, a database, an app or a form has more in its memory than is written down here. */
const WHOLE =
  /^\/w\/[^/]+\/(?:(?:today|inbox|projects|my-issues|docs|chat)(?:\/|$)|p\/[^/]+(?:\/(?:issues|docs|chat)(?:\/|$)|\/?$))/;
/** Something waits for an answer, stands open or is chosen. Or it is a page inside the page, which keeps its own memory. */
const OPEN = [
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[role="listbox"]',
  '.selection-bar',
  '[data-sonner-toast]',
  'iframe',
  // What is being dragged, played or read out.
  '[data-dragging]',
  'video',
  'audio',
].join();
const FIELDS = 'input:not([type="checkbox"], [type="radio"], [type="hidden"]), textarea, [contenteditable="true"]';

const textOf = (el: Element) =>
  el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el.value : el.textContent;

/** Whether this page can end without anybody losing anything. */
export function maySleep(): boolean {
  return (
    document.hidden &&
    !heldAwake() &&
    WHOLE.test(location.pathname) &&
    // It starts again from this Mac alone. Another server may be out of reach by then, and what is on the page is still there.
    !activeHomeIsRemote() &&
    settled() &&
    !document.querySelector(OPEN) &&
    // Words the page does not keep by itself.
    ![...document.querySelectorAll(FIELDS)].some((el) => wroteIn(el) && !!textOf(el) && !el.closest('[data-kept]'))
  );
}

function spotOf(el: Element): Spot {
  const [name] = el.classList;
  const selector =
    el.id && !el.id.includes(':') ? `#${CSS.escape(el.id)}` : el.localName + (name ? `.${CSS.escape(name)}` : '');
  return [selector, [...document.querySelectorAll(selector)].indexOf(el)];
}
const find = ([selector, nth]: Spot) => document.querySelectorAll<HTMLElement>(selector)[nth];

const ROWS = '[data-row], [data-issue]';
const keyOf = (row: HTMLElement) => row.dataset.row ?? row.dataset.issue;
const below = (row: Element, box: Element) => row.getBoundingClientRect().top - box.getBoundingClientRect().top;

/** Whether what has the keys shows it. Asked as they come, for on a hidden page nothing does. */
let ring = false;

function focusNow(): Sleep['focus'] {
  const el = document.activeElement;
  if (!el || el === document.body) return undefined;
  const of = spotOf(el);
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement)
    return {
      of,
      ring,
      caret: el.selectionStart === null ? undefined : [el.selectionStart, el.selectionEnd ?? el.selectionStart],
    };
  const { anchorNode: node, anchorOffset: at } = getSelection() ?? {};
  if (!node || at === undefined || !el.contains(node) || !el.matches('[contenteditable="true"]')) return { of, ring };
  const path: number[] = [];
  for (let n: Node = node; n !== el && n.parentNode; n = n.parentNode)
    path.unshift([...n.parentNode.childNodes].indexOf(n as ChildNode));
  return { of, ring, caret: [at, at], in: { path, text: node.textContent ?? '' } };
}

const words = () => document.querySelector('main')?.textContent?.trim().length ?? 0;

/** Where everything on the page stands now. */
export function standing(): Omit<Sleep, 'at' | 'state'> {
  const places: Sleep['places'] = [];
  for (const el of document.querySelectorAll<HTMLElement>('#root *')) {
    if (!el.scrollTop && !el.scrollLeft) continue;
    const row = [...el.querySelectorAll<HTMLElement>(ROWS)].find((r) => below(r, el) >= 0);
    places.push({ of: spotOf(el), top: el.scrollTop, left: el.scrollLeft, row: row && [keyOf(row)!, below(row, el)] });
  }
  const { art } = scene();
  return { places, focus: focusNow(), print: document.documentElement.dataset.art === 'full' || !!art, words: words() };
}

/** Scrolls one box back. True once it stands where it did, or has nothing more to scroll. */
function put({ of, top, left, row }: Sleep['places'][number]): boolean {
  const el = find(of);
  if (!el) return false;
  const read = row && [...el.querySelectorAll<HTMLElement>(ROWS)].find((r) => keyOf(r) === row[0]);
  // What came or went above it since then does not move what was being read.
  const down = read ? el.scrollTop + below(read, el) - row[1] : top;
  // A feed is scrolled up from its end, and draws and measures what is above as it is reached. It cannot jump past that.
  const far = down < 0 ? el.clientHeight * 0.75 : Infinity;
  if (Math.abs(el.scrollTop - down) > 1) el.scrollTop += Math.min(far, Math.max(-far, down - el.scrollTop));
  if (Math.abs(el.scrollLeft - left) > 1) el.scrollLeft = left;
  return Math.abs(el.scrollTop - down) <= 1 && Math.abs(el.scrollLeft - left) <= 1;
}

function focusAgain({ of, ring: shown, caret, in: inside }: NonNullable<Sleep['focus']>) {
  // The page gave the keys to its heading as it opened. Nobody has touched it yet, or this would not be asked.
  const el = find(of);
  if (!el) return;
  // A button that was clicked has the keys and shows no ring, but one that is given them does.
  el.focus({ preventScroll: true, focusVisible: shown });
  ring = shown;
  if (!caret) return;
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) return el.setSelectionRange(...caret);
  const node = inside?.path.reduce<Node | undefined>((n, i) => n?.childNodes[i], el);
  // Somebody else may have written there since.
  if (node && node.textContent === inside?.text) getSelection()?.collapse(node, caret[0]);
}

/** The page has come, with words on it. Before that there is only the frame that stands in for it. */
const come = () => settled() && words() > 0;
const printed = () =>
  !document.querySelector('.living-sheet:not([data-print="live"]:not([data-over]), [data-print="still"])');
const SIGNS = ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const;

/** Puts everything back where it was, and then says so. Whoever comes first, the page or its person, has the last word. */
export function comeBack(sleep: Sleep, back: () => void) {
  const until = performance.now() + LONGEST_MS;
  // It was open already: nothing on it comes in anew.
  document.documentElement.removeAttribute('data-rise');
  let over = false;
  const end = () => {
    if (over) return;
    over = true;
    for (const sign of SIGNS) removeEventListener(sign, end, true);
    awake();
    back();
  };
  for (const sign of SIGNS) addEventListener(sign, end, { capture: true, passive: true });
  // Its first words are there before the rest has been asked for. A page may well come back with fewer than it had.
  const whole = () => words() >= sleep.words * 0.9;
  let still = 0;
  let tall: string | undefined;
  const frame = () => {
    if (over) return;
    const there = sleep.places.filter((place) => !put(place)).length === 0;
    const now = come() ? [words(), ...sleep.places.map(({ of }) => find(of)?.scrollHeight)].join() : undefined;
    still = now !== undefined && now === tall ? still + 1 : 0;
    tall = now;
    // Once is not enough, as a page that has just come in may still put itself at its top.
    if ((there && whole() && still > 1 && (!sleep.print || printed())) || still > STILL || performance.now() > until) {
      if (sleep.focus) focusAgain(sleep.focus);
      return end();
    }
    requestAnimationFrame(frame);
  };
  frame();
}

async function fallAsleep(bridge: NativeBridge) {
  if ((await bridge.invoke<boolean>('window_sleep')) !== true || !maySleep()) return false;
  try {
    // One that started again out of sight has yet to go back to where it was.
    writeDown(slept() ?? standing());
  } catch {
    return false;
  }
  // The page does not hear that it ends. What it does when it goes, it does now.
  window.dispatchEvent(new Event('pagehide'));
  try {
    // Something that had to be sent as it went would end with the page.
    if (!working()) await bridge.invoke('window_slept');
  } finally {
    // Still here, as the window was seen after all. The page has said goodbye, so it starts again.
    location.reload();
  }
  return true;
}

/** Watches for the moment this page can sleep, and brings it back if that is how it started. */
export function watchSleep(bridge = nativeBridge()) {
  if (!bridge) return;
  const sleep = slept();
  if (sleep) comeBack(sleep, () => void bridge.invoke('window_woken').catch(() => {}));
  document.addEventListener('focusin', (e) => (ring = (e.target as Element).matches(':focus-visible')), true);
  let hiddenAt = 0;
  let after = AFTER_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const look = async () => {
    const rest = hiddenAt + after - Date.now();
    // An app that does not know how to sleep says no for good.
    const fell = rest <= 0 && maySleep() && (await fallAsleep(bridge).catch(() => null));
    if (document.hidden && fell !== null) timer = setTimeout(() => void look(), Math.max(rest, LOOK_AGAIN_MS));
  };
  const wait = () => {
    clearTimeout(timer);
    timer = setTimeout(() => void look(), Math.max(0, hiddenAt + after - Date.now()));
  };
  const seen = () => {
    clearTimeout(timer);
    if (!document.hidden) return;
    hiddenAt = Date.now();
    after = AFTER_MS;
    wait();
  };
  document.addEventListener('visibilitychange', seen);
  // The app hears it from the system (krnl-desktop src/asleep.rs).
  window.addEventListener('krnl:memory-short', () => {
    if (!document.hidden) return;
    after = SHORT_MS;
    wait();
  });
  if (document.hidden) seen();
}
