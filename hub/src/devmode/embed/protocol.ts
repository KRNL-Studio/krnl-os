/* The messages between the overlay (on the app's page, devmode-overlay.js) and the KRNL OS frame it
   embeds (devmode-frame.js). The overlay never holds the member's token: it asks the frame, and the
   frame calls KRNL OS. docs/devmode.md has the whole picture. */
import type { PinEvidence, PinPage, PinTarget } from '../../../convex/lib/devmode';

export type { PinEvidence, PinPage, PinTarget };

export const TAG = 'krnl-devmode';

/** The protocol this overlay and this frame speak. Every message carries its version as the value of TAG.
 *  The frame answers this version and the one before it. An overlay older than that is told to update,
 *  which its status line shows as it is, so the notice is plain words. A published overlay never changes
 *  (docs/devmode.md), so raising this number is how a change to the messages reaches the old ones. */
export const PROTOCOL = 2;
export const OLDEST_PROTOCOL = PROTOCOL - 1;

/** What an overlay older than the frame serves is told. */
export const UPDATE_DEVMODE = 'Update @krnl/devmode to keep using dev mode';
/** What an overlay newer than the frame is told (the frame was rolled back). */
export const FRAME_TOO_OLD = 'This KRNL OS is older than @krnl/devmode and cannot serve dev mode yet';

/** The version a message carries, or null when it is not one of ours. */
export const protocolOf = (d: unknown): number | null => {
  const v = isMessage(d) ? d[TAG] : null;
  return typeof v === 'number' && Number.isInteger(v) ? v : null;
};

/** Whether the frame serves a version: `outdated` and `newer` get an error, not an answer. */
export const fitProtocol = (version: number): 'ok' | 'outdated' | 'newer' =>
  version > PROTOCOL ? 'newer' : version < OLDEST_PROTOCOL ? 'outdated' : 'ok';

/** What the frame does with a message from the overlay that embeds it. */
export type Gate = { serve: number } | { refuse: Record<string, unknown> } | { ignore: true };

/** Serve the message (at its version), refuse it with an error the overlay shows as words, or ignore it
 *  (not ours, or nothing to answer). Nothing else in a refused message is read. */
export function gate(data: unknown): Gate {
  const version = protocolOf(data);
  if (version === null) return { ignore: true };
  const fit = fitProtocol(version);
  if (fit === 'ok') return { serve: version };
  const id = (data as { id?: unknown }).id;
  if (typeof id !== 'number') return { ignore: true };
  const message = fit === 'outdated' ? UPDATE_DEVMODE : FRAME_TOO_OLD;
  return { refuse: { [TAG]: version, id, error: { code: fit, message } satisfies Failure } };
}

/** What the loader leaves on the page for the overlay (window.__krnlDevmode). */
export type Config = {
  site: string;
  /** KRNL OS's origin: where the frame is, and the only address the overlay sends a message to. */
  base: string;
  /** Use the member device hand-off instead of hosted approval. */
  member?: true;
  build?: string;
  /** Where the app mounts @krnl/devmode. Default /krnl-devmode. */
  mount?: string;
  /** Set by the overlay once it runs: shows dev mode (true), hides it (false), or flips it (nothing). */
  toggle?: (on?: boolean) => void;
};

/** Whether what the page left is a config the overlay may start with: the page is untrusted data too. */
export function isConfig(c: unknown): c is Config {
  if (!c || typeof c !== 'object') return false;
  const { site, base, member, build, mount } = c as Record<string, unknown>;
  if (typeof site !== 'string' || !/^[a-z0-9]{16,40}$/.test(site)) return false;
  if (typeof base !== 'string') return false;
  try {
    const url = new URL(base);
    if (!/^https?:$/.test(url.protocol) || url.origin !== base) return false;
    if (member !== undefined && (member !== true || url.protocol !== 'https:')) return false;
  } catch {
    return false;
  }
  return (build === undefined || (typeof build === 'string' && build.length <= 100)) && (mount === undefined || typeof mount === 'string');
}

/** A link into KRNL OS from a path the frame sent. Only a path on KRNL OS's own origin gets through, so
 *  data from the frame can never point a link at another site (`@evil.test`, `//evil.test`, `javascript:`). */
export function osUrl(base: string, path: unknown): string | null {
  if (typeof path !== 'string' || !path.startsWith('/')) return null;
  try {
    const url = new URL(path, base);
    return url.origin === new URL(base).origin ? url.href : null;
  } catch {
    return null;
  }
}

export type Shot = { role: 'page' | 'element'; blob: Blob };

export type NewPin = {
  /** Short, one line; KRNL OS fills it from the note's first sentence when it is empty. */
  title: string;
  note: string;
  url: string;
  target: PinTarget;
  page: PinPage;
  evidence: PinEvidence;
  build?: string;
  shots: Shot[];
};

export type Calls = {
  hello: { args: Record<string, never>; result: Hello };
  pins: { args: { route: string }; result: PagePin[] };
  file: { args: NewPin; result: Filed };
  pass: { args: Record<string, never>; result: Pass };
  disconnect: { args: Record<string, never>; result: null };
};
export type Action = keyof Calls;

export type Hello = {
  me: { name: string; avatarUrl?: string };
  site: { name: string };
  project: { name: string; key: string };
  canFile: boolean;
  /** Paths on KRNL OS. */
  issues: string;
};

export type PagePin = {
  id: string;
  issueId: string;
  key: string;
  title: string;
  status: 'open' | 'working' | 'done';
  target: PinTarget;
  by: string;
};

/** A pass for the app's own dev mode (@krnl/devmode): good at this origin only, until `expiresAt` (ms). */
export type Pass = { token: string; expiresAt: number };

export type Filed = { pinId: string; issueId: string; key: string; path: string; shots: number };

export type Failure = { code: string; message: string };

/** A failed call, as the overlay sees it. */
export class DevmodeError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Overlay to frame, sent with TAG: PROTOCOL. */
export type Request = { id: number; action: Action; args: unknown };
/** Frame to overlay, sent with the TAG the overlay spoke: an answer to a request, or news (connected, signed out, how tall the card is). */
export type Reply = { id: number; result?: unknown; error?: Failure };
export type Notice = { event: 'connected' | 'signed-out' } | { event: 'card'; height: number };

/** The popup to the frame, once the member approves. Same origin only. */
export type Approval = { [TAG]: 'token'; site: string; origin: string; token: string };

export const isMessage = (d: unknown): d is Record<string, unknown> => !!d && typeof d === 'object' && TAG in d;
