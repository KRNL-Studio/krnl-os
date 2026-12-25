// Workspace API keys (KOB-144): how long one may last and the day it ends, as a person reads it. The server checks
// and names the same days (krnl-api's keys.rs).

export const KEY_DAY = 24 * 60 * 60_000;
/** What Settings offers. The API takes any whole number of days up to a year, the most the owner approved. */
export const KEY_DAYS = [7, 30, 90, 365] as const;

export const keyDay = (at: number) =>
  new Date(at).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
