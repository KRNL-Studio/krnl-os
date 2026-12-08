import { useEffect, useRef } from 'react';
import { listKey, plainKey, sequences, type ListAction, type SequenceBinding } from './keys';

/*
 * The hooks that bind lib/keys.ts's rules. They live apart from it so that file stays free of React, which dev mode's
 * overlay must not carry.
 */

/**
 * Bind sequences for the whole window. The listener runs in the capture phase, so the key that completes a sequence
 * is claimed (preventDefault) before any page sees it: the I of G then I never also reaches a page's own I.
 * Sequences follow the single-key rules: never while typing or composing, never in a dialog, menu or list, never
 * with a modifier.
 */
export function useKeySequences<T>(bindings: readonly SequenceBinding<T>[], onMatch: (value: T) => void, enabled = true) {
  const latest = useRef(onMatch);
  // Read at each key, so new bindings (a live workspace update) never drop a G pressed a moment before.
  const current = useRef(bindings);
  useEffect(() => {
    latest.current = onMatch;
    current.current = bindings;
  });
  useEffect(() => {
    if (!enabled) return;
    const seq = sequences(() => current.current);
    const onKey = (e: KeyboardEvent) => {
      if (!plainKey(e)) return seq.reset();
      const hit = seq.press(e);
      if (hit === null) return;
      e.preventDefault();
      latest.current(hit);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [enabled]);
}

/** Bind the list keys a list handles. A key it has no handler for is left to others. */
export function useListKeys(handlers: Partial<Record<ListAction, () => void>>, enabled = true) {
  const latest = useRef(handlers);
  useEffect(() => {
    latest.current = handlers;
  });
  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => {
      const action = listKey(e);
      const run = action && latest.current[action];
      if (!run) return;
      e.preventDefault();
      run();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [enabled]);
}
