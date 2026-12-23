/* An invite to a self-hosted server (krnl-api remote_auth/invites.rs). Its admin makes one in Settings or with
   `krnl-serve invite create`, and gives the person its link, `https://<server>/auth/invite#<code>`, or the code
   alone, `krnli1.` and 43 more characters. The Add home dialog takes either: the native side trades the code
   for this device's own token once (remote_homes.rs `redeem`), and the token goes to the keychain, never to
   the page. */

/** The page an invite link opens on the server. */
export const INVITE_PATH = '/auth/invite';

const CODE = /^krnli1\.[A-Za-z0-9_-]{20,200}$/;

/** An invite's code, and the server it is for when it came as a link. */
export type Invite = { code: string; origin?: string };

/** The invite in what the person pasted, or null when it is not one (a bearer token, say). */
export function parseInvite(text: string): Invite | null {
  const t = text.trim();
  if (CODE.test(t)) return { code: t };
  if (!/^https?:\/\//i.test(t)) return null;
  let url: URL;
  try {
    url = new URL(t);
  } catch {
    return null;
  }
  const code = url.hash.slice(1);
  if (url.pathname !== INVITE_PATH || url.search || !CODE.test(code)) return null;
  return { code, origin: url.origin };
}

/** The link for an invite's code on the server at `origin`, when the server did not make one itself. */
export function inviteLink(origin: string, code: string): string {
  return `${origin.replace(/\/+$/, '')}${INVITE_PATH}#${code}`;
}

/** What this device is called in the server's list of devices. */
export function deviceName(userAgent = typeof navigator === 'undefined' ? '' : navigator.userAgent): string {
  const os = /Mac OS X|Macintosh/.test(userAgent)
    ? 'macOS'
    : /Windows/.test(userAgent)
      ? 'Windows'
      : /Linux/.test(userAgent)
        ? 'Linux'
        : '';
  return os ? `KRNL OS desktop on ${os}` : 'KRNL OS desktop';
}

/** A core may omit the email if the account has none. */
export function signInMessage(name: string, email: string): string {
  return email ? `Signed in to ${name} as ${email}` : `Signed in to ${name}`;
}
