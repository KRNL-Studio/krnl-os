/**
 * Names for controls that repeat down a list. Eighty "Mark done" buttons tell a screen reader user
 * nothing about which row each one is for, so a row's button says what it does and to what:
 * "Mark done: Fix the login page". The visible text stays the first words, so voice control still works
 * ("click Mark done"), and the full name is what a screen reader reads.
 */

const MAX_SUBJECT = 80;

/** One line of at most `max` characters, or an empty string. Words are not cut mid-way when avoidable. */
function oneLine(text: string | null | undefined, max: number): string {
  const line = (text ?? '').replace(/\s+/g, ' ').trim();
  if (line.length <= max) return line;
  const cut = line.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** "Revoke: Laptop key". With no subject (a row with no title yet) it is just the action. */
export function rowAction(action: string, subject: string | null | undefined, max = MAX_SUBJECT): string {
  const what = oneLine(subject, max);
  return what ? `${action}: ${what}` : action;
}
