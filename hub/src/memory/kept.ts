import { useSyncExternalStore } from 'react';
import { onSignOutElsewhere, signedOut } from '../auth/signedOut';

/* What is being written and is not saved yet, kept in this tab, so a reload or a look at another page does not cost it. */

const PREFIX = 'atlas.unsaved.memory.';

export function readKept(key: string): string | null {
  try {
    return sessionStorage.getItem(PREFIX + key);
  } catch {
    return null;
  }
}

export function keep(key: string, text: string | null) {
  try {
    if (text === null) sessionStorage.removeItem(PREFIX + key);
    else if (!signedOut()) sessionStorage.setItem(PREFIX + key, text);
  } catch {
    /* Without storage it lasts as long as the page does. */
  }
}

/** Those with a save on its way. A page that is left and opened again finds the same one here, and so hears the answer. */
const onTheWay = new Map<string, Unsaved>();

/** Forgets all of it: the person signed out on purpose. Every tab has its own, so each does this for itself. */
export function forgetMemory() {
  onTheWay.clear();
  try {
    for (const key of Object.keys(sessionStorage)) if (key.startsWith(PREFIX)) sessionStorage.removeItem(key);
  } catch {
    /* Storage blocked: nothing was kept. */
  }
}
onSignOutElsewhere(forgetMemory);

/** One text that is being written. The tab has a copy of it until the core has it. */
export class Unsaved {
  /** `failed` is why it is not saved, and is empty when there is no more to say than that. */
  now: { readonly text: string | null; readonly failed?: string };
  /** The caret is in it. */
  caret = false;
  private heard = new Set<() => void>();
  private saves = 0;

  constructor(private key: string) {
    const text = readKept(key);
    this.now = { text, failed: text === null ? undefined : '' };
  }
  get sending() {
    return this.saves > 0;
  }
  readonly subscribe = (tell: () => void) => {
    this.heard.add(tell);
    return () => void this.heard.delete(tell);
  };
  writing(caret: boolean) {
    this.caret = caret;
  }
  set(text: string | null, failed?: string) {
    this.now = { text, failed };
    keep(this.key, text);
    this.heard.forEach((tell) => tell());
  }
  /** A line gets a new id with its new words, and what is written in it goes along. */
  move(key: string) {
    if (key === this.key) return;
    if (this.now.text !== null) {
      keep(this.key, null);
      keep(key, this.now.text);
    }
    if (onTheWay.delete(this.key)) onTheWay.set(key, this);
    this.key = key;
  }
  async during<T>(save: Promise<T>): Promise<T> {
    this.saves++;
    onTheWay.set(this.key, this);
    try {
      return await save;
    } finally {
      if (!--this.saves && onTheWay.get(this.key) === this) onTheWay.delete(this.key);
    }
  }
}

export const unsaved = (key: string) => onTheWay.get(key) ?? new Unsaved(key);
export const useUnsaved = (text: Unsaved) => useSyncExternalStore(text.subscribe, () => text.now);

/** Takes out what was kept for lines that are not there any more. */
export function takeStrays(place: string, ids: readonly string[]): string[] {
  const here = `${PREFIX}${place}.`;
  try {
    const keys = Object.keys(sessionStorage).filter((key) => key.startsWith(here) && !onTheWay.has(key.slice(PREFIX.length)) && !ids.includes(key.slice(here.length)));
    return keys.flatMap((key) => {
      const text = sessionStorage.getItem(key);
      sessionStorage.removeItem(key);
      return text ? [text] : [];
    });
  } catch {
    return [];
  }
}
