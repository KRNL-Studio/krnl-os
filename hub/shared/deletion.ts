// Deleting a workspace or an account (KOB-17): the waits, and the day it goes as a person reads it. Shared by the
// server's messages and the app's screens, so both name the same day.

const DAY = 24 * 60 * 60_000;
/** A workspace is read-only this long before it goes, and any owner can cancel. */
export const WORKSPACE_GRACE_MS = 14 * DAY;
/** An account is locked this long before it goes, and its owner can cancel by signing in. */
export const ACCOUNT_GRACE_MS = 7 * DAY;
/** What someone whose account has no email address types to delete it, in place of the address. */
export const NO_EMAIL_CONFIRM = 'DELETE MY ACCOUNT';

export const deletionDay = (at: number) =>
  new Date(at).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

export const closingText = (at: number) =>
  `This workspace is read-only: it will be deleted on ${deletionDay(at)}. An owner can cancel in Settings.`;
