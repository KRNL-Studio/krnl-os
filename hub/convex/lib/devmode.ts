import type { Infer } from 'convex/values';
import type { pinEvidence, pinPage, pinTarget } from '../schema';

export type PinTarget = Infer<typeof pinTarget>;
export type PinPage = Infer<typeof pinPage>;
export type PinEvidence = Infer<typeof pinEvidence>;

/** The label on every issue a pin files; the issues list filters on it. */
export const PIN_LABEL = 'pin';
export const ORIGINS_MAX = 20;
/** The longest issue title a pin files. */
export const TITLE_MAX = 120;
export const CONNECTION_DAYS = 30;
export const SHOT_MAX_BYTES = 8 * 1024 * 1024;
export const SHOT_TYPES = /^image\/(png|jpeg|webp)$/;

const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '[::1]']);

/** `localhost` and any name under it. RFC 6761 reserves `.localhost` for loopback, and browsers resolve it so. */
const isLoopback = (host: string) => LOOPBACK_ADDRESSES.has(host) || /^(?:[^.]+\.)*localhost$/.test(host);

/** An exact origin dev mode may run on: https anywhere, http only on this machine. Null when it is not one. */
export function cleanOrigin(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (url.username || url.password || (url.pathname !== '/' && url.pathname !== '') || url.search || url.hash)
    return null;
  if (url.protocol === 'https:' || (url.protocol === 'http:' && isLoopback(url.hostname))) return url.origin;
  return null;
}

const SECRET_KEY = /token|secret|key|pass|auth|code|session|sig|jwt|otp|nonce|state/i;

/** The page's address with the values of secret-looking query keys removed. Null when it is not on `origin`. */
export function cleanUrl(value: string, origin: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.origin !== origin) return null;
  url.username = '';
  url.password = '';
  for (const key of [...url.searchParams.keys()]) if (SECRET_KEY.test(key)) url.searchParams.set(key, 'redacted');
  // A fragment with parameters in it often carries tokens (OAuth); one that is only a route does not.
  if (url.hash.includes('=')) url.hash = '';
  return url.href.slice(0, 2000);
}

export const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) : s);

/** Keeps a browser-sent pin within its limits: every string and list is cut to size, never trusted to be. */
export function cleanPin(p: { target: PinTarget; page: PinPage; evidence: PinEvidence; build?: string }) {
  const t = p.target;
  const num = (n: number) => (Number.isFinite(n) ? Math.round(n * 1000) / 1000 : 0);
  const opt = (s: string | undefined, n: number) => (s ? clip(s, n) : undefined);
  return {
    target: {
      tag: clip(t.tag.toLowerCase(), 40),
      testId: opt(t.testId, 200),
      domId: opt(t.domId, 200),
      role: opt(t.role, 60),
      name: opt(t.name, 200),
      text: opt(t.text, 200),
      css: t.css.slice(0, 3).map((s) => clip(s, 500)),
      rect: { x: num(t.rect.x), y: num(t.rect.y), w: num(t.rect.w), h: num(t.rect.h) },
      point: { x: Math.min(1, Math.max(0, num(t.point.x))), y: Math.min(1, Math.max(0, num(t.point.y))) },
    },
    page: {
      title: clip(p.page.title, 300),
      viewport: { w: num(p.page.viewport.w), h: num(p.page.viewport.h), dpr: num(p.page.viewport.dpr) },
      scrollY: num(p.page.scrollY),
      theme: p.page.theme,
      userAgent: clip(p.page.userAgent, 300),
    },
    evidence: {
      console: p.evidence.console
        .slice(-20)
        .map((c) => ({ level: clip(c.level, 10), text: clip(c.text, 500), at: num(c.at) })),
      network: p.evidence.network
        .slice(-20)
        .map((r) => ({
          method: clip(r.method, 10),
          url: clip(r.url, 500),
          status: num(r.status),
          ms: num(r.ms),
          at: num(r.at),
        })),
      steps: p.evidence.steps
        .slice(-15)
        .map((s) => ({ kind: clip(s.kind, 20), label: clip(s.label, 200), at: num(s.at) })),
    },
    build: opt(p.build, 100),
  };
}

/** How a person names the element: `button "Save"`, `link "Pricing"`, or its tag and selector. */
export function elementLabel(t: PinTarget) {
  const what = t.role ?? t.tag;
  const said = t.name ?? t.text;
  if (said) return `${what} "${clip(said.replace(/\s+/g, ' ').trim(), 60)}"`;
  return t.css[0] ?? t.tag;
}

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();
/** Trailing full stops, commas and the like are not part of a title; kept only when nothing else is left.
 *  Walked from the end: a pattern ending in `+$` reads a long run of them again from every point in it. */
function tidy(s: string) {
  let end = s.length;
  while (end > 0 && /[\s.,;:]/.test(s[end - 1])) end--;
  return end ? s.slice(0, end) : s;
}
/** Up to the first full stop, question or exclamation mark that ends a sentence: followed by a space and
 *  a capital or a number, or by the end. "1.5", "v2.0" and "e.g. the" do not end one. */
const SENTENCE = /^(.*?[.!?]+["')\]]*)(?=\s+[\p{Lu}\p{N}"'([]|\s*$)/u;

function firstSentence(note: string) {
  // Only the start of the line can become the title, so only the start is read: SENTENCE takes time in the
  // square of a long run of full stops, and the server reads whatever note a member sends. Twice TITLE_MAX
  // keeps every title the same, since one longer than that is cut to TITLE_MAX anyway.
  const line = oneLine(note.trim().split(/\r?\n/, 1)[0] ?? '').slice(0, 2 * TITLE_MAX + 2);
  return SENTENCE.exec(line)?.[1] ?? line;
}

/** Whole words only: the last one that fits, or the whole string when it fits. */
function cutAtWord(s: string, max: number) {
  if (s.length <= max) return s;
  const head = s.slice(0, max);
  // A space right after the limit means the head already ends on a whole word.
  const space = s[max] === ' ' ? max : head.lastIndexOf(' ');
  // One word longer than the limit can only be cut where it is, but not through an emoji.
  return tidy(space > 0 ? head.slice(0, space) : head.replace(/[\uD800-\uDBFF]$/, ''));
}

/** A pin's issue title: the one the person wrote, or else the first sentence of the note. One line, at
 *  most TITLE_MAX characters, cut between words. Empty only when both are empty. */
export function pinTitle(given: string | undefined, note: string): string {
  const own = tidy(oneLine(given ?? ''));
  return cutAtWord(own || tidy(oneLine(firstSentence(note))), TITLE_MAX);
}

/** The issue a pin files: the title (see pinTitle), and the whole note followed by where it was left,
 *  readable without the pin itself. */
export function pinIssue(
  input: { title?: string; note: string },
  pin: { url: string; route: string; target: PinTarget; page: PinPage; build?: string },
) {
  const note = input.note.trim();
  const title = pinTitle(input.title, note) || `Something on ${pin.route}`;
  const where = pin.page.title ? `${pin.page.title} (${pin.route})` : pin.route;
  const label = elementLabel(pin.target).replace(/`/g, "'");
  const build = pin.build ? ` Build ${pin.build}.` : '';
  const pinned = `Pinned in dev mode on [${where.replace(/[[\]]/g, '')}](${pin.url}), at \`${label}\`.${build}`;
  return { title, description: note ? `${note}\n\n${pinned}` : pinned };
}

/** "Chrome 153 on macOS", from a user agent, for people and agents reading a pin. */
export function browserOf(ua: string): string {
  const v = (re: RegExp) => re.exec(ua)?.[1];
  const name = v(/Edg\/(\d+)/)
    ? `Edge ${v(/Edg\/(\d+)/)}`
    : v(/Firefox\/(\d+)/)
      ? `Firefox ${v(/Firefox\/(\d+)/)}`
      : v(/Chrome\/(\d+)/)
        ? `Chrome ${v(/Chrome\/(\d+)/)}`
        : v(/Version\/(\d+)[\d.]* .*Safari/)
          ? `Safari ${v(/Version\/(\d+)/)}`
          : '';
  const os = /iPhone|iPad/.test(ua)
    ? 'iOS'
    : /Android/.test(ua)
      ? 'Android'
      : /Mac OS X/.test(ua)
        ? 'macOS'
        : /Windows/.test(ua)
          ? 'Windows'
          : /Linux|X11/.test(ua)
            ? 'Linux'
            : '';
  return [name || 'A browser', os && `on ${os}`].filter(Boolean).join(' ');
}
