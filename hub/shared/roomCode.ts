// Room codes. A code is eight letters and digits, shown as XXXX-XXXX and stored without the dash.
// People paste it from a chat, a screenshot or a document, so it can arrive with the dash, with
// spaces, in lower case, or with a typographic dash or a hidden character. The page and the server's
// join both use `normaliseRoomCode`, so a code that joins from one client joins from every client.

/** Letters and digits in a code. */
export const ROOM_CODE_LENGTH = 8;

/** The stored form of a code: upper case, with everything that is not a letter or a digit dropped.
 *  That covers surrounding spaces and line breaks, spaces inside, and every kind of dash (hyphen,
 *  non-breaking hyphen, en and em dash) as well as zero-width characters that a copy can carry. */
export function normaliseRoomCode(raw: string) {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/** The code as people read it, XXXX-XXXX. */
export function displayRoomCode(code: string) {
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}
