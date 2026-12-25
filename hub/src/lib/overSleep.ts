import { useEffect, useState, type Dispatch, type SetStateAction } from 'react';

/* What a page writes down before it sleeps (src/shell/sleep.ts), for the same page to read as it comes back. */

const KEY = 'krnl.asleep';

/** An element by what it is and which one of those it is, as the page is made again from nothing. */
export type Spot = [selector: string, nth: number];
export type Sleep = {
  /** The address. The record is for the page at this one alone. */
  at: string;
  /** What `useOverSleep` had, by name. */
  state: Record<string, unknown>;
  /** What was scrolled, and the row that was being read, with how far below the top of the box it stood. */
  places: { of: Spot; top: number; left: number; row?: [key: string, y: number] }[];
  /** Where the keys go, and whether it shows. In a text field its caret, and in an editor the text it stands in. */
  focus?: { of: Spot; ring: boolean; caret?: [from: number, to: number]; in?: { path: number[]; text: string } };
  /** The print was part of this page. */
  print: boolean;
  /** How many letters there were to read. */
  words: number;
};

const address = () => location.pathname + location.search + location.hash;
const state = new Map<string, unknown>();
const waking = new Set<() => void>();
let record: Sleep | null | undefined;

/** What this page slept with, until it is awake. Null when it did not sleep. */
export function slept(): Sleep | null {
  if (record !== undefined) return record;
  try {
    const kept = JSON.parse(sessionStorage.getItem(KEY) ?? 'null') as Sleep | null;
    record = kept?.at === address() ? kept : null;
  } catch {
    record = null;
  }
  return record;
}

/** The page is awake: from here on a page that opens starts from its own beginning. */
export function awake() {
  record = null;
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    /* Storage blocked: nothing was written down either. */
  }
  for (const tell of waking) tell();
}

/** Told when a page that slept is awake. Returns the function that stops that. */
export function onAwake(tell: () => void): () => void {
  waking.add(tell);
  return () => void waking.delete(tell);
}

/** Throws when it cannot be written down. */
export function writeDown({ places, focus, print, words }: Omit<Sleep, 'at' | 'state'>) {
  const sleep: Sleep = { at: address(), state: Object.fromEntries(state), places, focus, print, words };
  sessionStorage.setItem(KEY, JSON.stringify(sleep));
}

/** State that is there again after the page has slept: what is chosen, open or searched for, and is not in the address. JSON only. */
export function useOverSleep<T>(name: string, first: T | (() => T)): [T, Dispatch<SetStateAction<T>>] {
  const [value, set] = useState<T>(() => {
    const kept = slept()?.state;
    if (kept && name in kept) return kept[name] as T;
    return first instanceof Function ? first() : first;
  });
  useEffect(() => {
    state.set(name, value);
    return () => void state.delete(name);
  }, [name, value]);
  return [value, set];
}
