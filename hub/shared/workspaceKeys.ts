// Workspace API keys (KOB-144): how long one may last and the day it ends, as a person reads it. Shared by the
// server's checks and messages and by Settings, so both offer and name the same days.

export const KEY_DAY = 24 * 60 * 60_000;
/** Approved by the owner: a workspace key lasts a year at most. */
export const KEY_MAX_DAYS = 365;
/** What Settings offers. The API takes any whole number of days up to KEY_MAX_DAYS. */
export const KEY_DAYS = [7, 30, 90, 365] as const;

export const keyDay = (at: number) =>
  new Date(at).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

export const expiredKeyText = (at: number) =>
  `This workspace API key expired on ${keyDay(at)}. An owner can make a new one in Settings, under Devices.`;
