import type { ReactNode } from 'react';

export type ConfirmAsk = {
  title: string;
  description?: ReactNode;
  /** What confirming does, as a verb: "Delete", "Remove", "Disconnect". */
  confirmLabel: string;
  destructive?: boolean;
};

type Show = (ask: ConfirmAsk, answer: (yes: boolean) => void) => void;
let show: Show | null = null;

/**
 * The app's confirm(): resolves true when the person confirms, false when they cancel or press Escape.
 * Use it where the action is one call after the answer; use <ConfirmDialog> when the dialog should wait
 * for the action to finish. window.confirm is not allowed (no-alert): it blocks the page, cannot be
 * styled, and some embedded views skip it and answer false at once.
 */
export function confirmAction(ask: ConfirmAsk): Promise<boolean> {
  return new Promise((resolve) => {
    if (show) show(ask, resolve);
    else resolve(false);
  });
}

/** Called by <ConfirmHost>, mounted once beside the toaster. */
export function setConfirmHost(next: Show | null) {
  show = next;
}
