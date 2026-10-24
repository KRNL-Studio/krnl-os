/* The messages between the overlay (on the app's page, devmode-overlay.js) and the KRNL OS frame it
   embeds (devmode-frame.js). The overlay never holds the member's token: it asks the frame, and the
   frame calls KRNL OS. docs/devmode.md has the whole picture. */
import type { PinEvidence, PinPage, PinTarget } from '../../../convex/lib/devmode';

export type { PinEvidence, PinPage, PinTarget };

export const TAG = 'krnl-devmode';

/** What the loader leaves on the page for the overlay. */
export type Config = {
  site: string;
  base: string;
  build?: string;
  /** Where the app mounts @krnl/devmode. Default /krnl-devmode. */
  mount?: string;
  toggle?: () => void;
};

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

/** Overlay to frame, sent with TAG: 1. */
export type Request = { id: number; action: Action; args: unknown };
/** Frame to overlay, sent with TAG: 1: an answer to a request, or news (connected, signed out, how tall the card is). */
export type Reply = { id: number; result?: unknown; error?: Failure };
export type Notice = { event: 'connected' | 'signed-out' } | { event: 'card'; height: number };

/** The popup to the frame, once the member approves. Same origin only. */
export type Approval = { [TAG]: 'token'; site: string; origin: string; token: string };

export const isMessage = (d: unknown): d is Record<string, unknown> => !!d && typeof d === 'object' && TAG in d;
