// What KRNL OS and the pages it serves agree on for the sign-in hand-off to what changed? and what's true?
// (server/sso.ts).

/** The clients, one for each app. There is no registration, and no other app can be added by asking. */
export const WHAT_CHANGED_CLIENT_ID = 'what-changed';
export const WHATS_TRUE_CLIENT_ID = 'whats-true';
export type SsoClientId = typeof WHAT_CHANGED_CLIENT_ID | typeof WHATS_TRUE_CLIENT_ID;

/** Where sign-in sends the browser to finish a hand-off that began signed out. The only address under
 *  /api/ that a sign-in may return to (server/session.ts), and the one the sign-in page leaves the app for. */
export const SSO_RESUME_PATH = '/api/auth/sso/resume';

/** How long a code works, and how long the ID token made from it does. */
export const SSO_CODE_SECONDS = 60;
export const SSO_TOKEN_SECONDS = 300;
