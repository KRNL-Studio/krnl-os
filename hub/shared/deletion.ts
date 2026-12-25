// Deleting a workspace or an account (KOB-17): the day it goes as a person reads it. The server's messages write it
// the same way (krnl-api's perms.rs).

/** What someone whose account has no email address types to delete it, in place of the address. */
export const NO_EMAIL_CONFIRM = 'DELETE MY ACCOUNT';

export const deletionDay = (at: number) =>
  new Date(at).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
