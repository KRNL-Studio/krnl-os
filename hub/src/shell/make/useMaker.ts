import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import type { Parts } from '@/theme/made/make';
import { build } from '@/theme/made/make';
import { readTheme } from '@/theme/contract';
import { tryOn } from '@/theme/made/wear';
import { DRAFT } from '@/theme/worn';
import { signedOut } from '@/auth/signedOut';

/* A theme on its way. Every change is a step that can be taken back, and one drag of a slider is one step. The app wears the theme from
   the moment something changes until the maker is closed. */

type Patch = Partial<Parts> | ((now: Parts) => Partial<Parts>);
type History = { past: Parts[]; now: Parts; next: Parts[]; held: string };
type Act = { patch: Patch; key: string } | 'undo' | 'redo' | 'let go';
const MOST = 200;

export function step(history: History, act: Act): History {
  const { past, now, next, held } = history;
  if (act === 'let go') return held ? { ...history, held: '' } : history;
  if (act === 'undo') return past.length ? { past: past.slice(0, -1), now: past[past.length - 1], next: [now, ...next], held: '' } : history;
  if (act === 'redo') return next.length ? { past: [...past, now], now: next[0], next: next.slice(1), held: '' } : history;
  const changed = { ...now, ...(typeof act.patch === 'function' ? act.patch(now) : act.patch) };
  return { past: held === act.key ? past : [...past, now].slice(-MOST), now: changed, next: [], held: act.key };
}

export function readDraft(): Parts | null {
  try {
    const saved = JSON.parse(localStorage.getItem(DRAFT) ?? 'null') as Parts | null;
    // A draft from another version of the app may not be one any more.
    return saved && readTheme(build(saved).theme) ? saved : null;
  } catch {
    return null;
  }
}
export function saveDraft(parts: Parts | null) {
  if (signedOut()) return;
  try {
    if (parts) localStorage.setItem(DRAFT, JSON.stringify(parts));
    else localStorage.removeItem(DRAFT);
  } catch {
    /* Without storage it is there until the maker closes. */
  }
}

export type Change = (patch: Patch, key: string) => void;

/** Whether something is on the window, large enough and solid enough to be seen. */
function seen(it: Element, wide: number, high: number): boolean {
  const { left, top, right, bottom } = it.getBoundingClientRect();
  if (Math.min(right, innerWidth) - Math.max(left, 0) < wide || Math.min(bottom, innerHeight) - Math.max(top, 0) < high) return false;
  if (getComputedStyle(it).visibility !== 'visible') return false;
  for (let el: Element | null = it; el; el = el.parentElement) if (Number(getComputedStyle(el).opacity) < 0.6) return false;
  return true;
}
/** Whether a press on it lands on it. */
function pressed(it: Element): boolean {
  const { left, top, width, height } = it.getBoundingClientRect();
  return it.contains(document.elementFromPoint(left + width / 2, top + height / 2));
}
/** Whether the way to Settings can be used. Nobody's own CSS is worn there, so from there this panel can always be opened again. A phone
 *  has none on every page, and then it is not there to look at. */
function wayBack(): boolean {
  const settings = document.querySelector('nav[data-surface="frame"] a[href$="/settings"]');
  return !!settings && seen(settings, 16, 16) && pressed(settings);
}
/** Whether the panel can still be seen and used. A menu or a message may lie over some of it. */
const inReach = (panel: Element | null | undefined) => !panel || (seen(panel, 200, 160) && [...panel.querySelectorAll('button')].some(pressed));

/** `live` until the panel starts to close: from then on the chosen theme is back. */
export function useMaker(begin: Parts, live: boolean) {
  const [history, act] = useReducer(step, begin, (now): History => ({ past: [], now, next: [], held: '' }));
  const { now } = history;
  const made = useMemo(() => build(now), [now]);
  const css = now.extra.css;
  // CSS that hides the panel, or the way back to it, is switched off. Nobody could get to it to take it out.
  const [lost, setLost] = useState<string>();
  const hidden = !!css && css === lost;
  const body = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const { css: _, ...own } = made.theme.own ?? {};
    tryOn(live ? (hidden ? { ...made.theme, own } : made.theme) : null);
  }, [made, live, hidden]);
  useLayoutEffect(() => () => tryOn(null), []);
  const back = useRef(false);
  useEffect(() => {
    back.current = wayBack();
  }, []);
  // Looked at again and again, as CSS can hide things slowly, or only under the pointer.
  useEffect(() => {
    if (!css || !live) return;
    const timer = setInterval(() => (inReach(body.current?.closest('.side-panel')) && (!back.current || wayBack())) || setLost(css), 200);
    return () => clearInterval(timer);
  }, [css, live]);

  const changed = now !== begin;
  const unsaved = useRef<Parts | null>(null);
  useEffect(() => {
    unsaved.current = changed ? now : null;
  });
  useEffect(() => {
    const keep = () => unsaved.current && saveDraft(unsaved.current);
    window.addEventListener('pagehide', keep);
    return () => {
      window.removeEventListener('pagehide', keep);
      keep();
    };
  }, []);

  return {
    body,
    parts: now,
    ...made,
    hidden,
    change: useCallback<Change>((patch, key) => act({ patch, key }), []),
    letGo: useCallback(() => act('let go'), []),
    undo: history.past.length ? () => act('undo') : undefined,
    redo: history.next.length ? () => act('redo') : undefined,
    changed,
    /** It is saved, so nothing is left to carry on with. */
    done: useCallback(() => {
      unsaved.current = null;
      saveDraft(null);
    }, []),
  };
}
