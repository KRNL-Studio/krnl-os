import type { ReactNode } from 'react';

export type ConfirmAsk = {
  title: string;
  description?: ReactNode;
  /** What confirming does, as a verb: "Delete", "Remove", "Disconnect". */
  confirmLabel: string;
  destructive?: boolean;
  /** False for actions that only change this device. */
  requiresServer?: boolean;
};

type Show = (ask: ConfirmAsk) => void;
let show: Show | null = null;
let waiting: ((yes: boolean) => void) | null = null;

/**
 * The app's confirm(): resolves true when the person confirms, false when they cancel or press Escape.
 * Use it where the action is one call after the answer and nothing else is open; inside a Dialog, and
 * where the dialog should wait for the action to finish, render <ConfirmDialog> there instead.
 * window.confirm is not allowed (no-alert): it blocks the page, cannot be styled, and some embedded
 * views skip it and answer false at once. One question at a time: a new one answers the open one false.
 */
export function confirmAction(ask: ConfirmAsk): Promise<boolean> {
  answerConfirm(false);
  const host = show;
  if (!host) return Promise.resolve(false);
  return new Promise((resolve) => {
    waiting = resolve;
    host(ask);
  });
}

/** The person's answer to the open question, from <ConfirmHost>. Only the first answer counts. */
export function answerConfirm(yes: boolean) {
  const answer = waiting;
  waiting = null;
  answer?.(yes);
}

/** Called by <ConfirmHost>, mounted once beside the toaster. Unmounting it answers the open question false. */
export function setConfirmHost(next: Show | null) {
  show = next;
  if (!next) answerConfirm(false);
}
