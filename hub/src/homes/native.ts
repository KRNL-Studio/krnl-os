/* The desktop app's native side (krnl-desktop src/remote_homes.rs), reached through Tauri's IPC. Only the
   app's own window on its loopback core has it: the commands are granted to that origin alone, and the page
   says it is that window by carrying the launch token the core gave it (window.__KRNL_LOCAL__). */

import { awakeFor } from '@/lib/awake';

export type NativeBridge = { invoke: <T = unknown>(command: string, args?: Record<string, unknown>) => Promise<T> };

type TauriWindow = Window & { __KRNL_LOCAL__?: { windowLabel?: string; platform?: string }; __TAURI_INTERNALS__?: NativeBridge };

export function desktopWindowLabel(): string | undefined {
  return typeof window === 'undefined' ? undefined : (window as TauriWindow).__KRNL_LOCAL__?.windowLabel;
}

/** Require an explicit platform for Linux-only commands, even on older desktop builds. */
export function linuxBridge(): NativeBridge | null {
  return typeof window !== 'undefined' && (window as TauriWindow).__KRNL_LOCAL__?.platform === 'linux'
    ? nativeBridge()
    : null;
}

export function nativeBridge(): NativeBridge | null {
  if (typeof window === 'undefined') return null;
  const w = window as TauriWindow;
  if (!w.__KRNL_LOCAL__ || typeof w.__TAURI_INTERNALS__?.invoke !== 'function') return null;
  const internals = w.__TAURI_INTERNALS__;
  return {
    invoke: (command, args) => {
      const answer = internals.invoke<never>(command, args);
      // A socket is always waiting for its next message, and going to sleep is no work to wait for.
      return command === 'remote_home_socket_next' || command.startsWith('window_') ? answer : awakeFor(answer);
    },
  };
}

/** This page load's id. The native side gives a socket only to the page that opened it (its window's label and
 *  this id), and closes a window's sockets when its page goes, so a reload or another page never reads them. */
export const PAGE_ID: string = (() => {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return 'page_' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
})();

/** A new id for one native call, so the page can cancel it (`remote_home_cancel`). */
export function requestId(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return 'req_' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** What a native command's refusal says, as a message a person can read. */
export function nativeError(error: unknown): string {
  if (typeof error === 'string' && error.trim()) return error;
  if (error instanceof Error && error.message) return error.message;
  return 'KRNL OS could not finish this. Try again.';
}

/* ------------------------------------------------------------ bytes over IPC */

export function toBase64(bytes: Uint8Array): string {
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

export function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const raw = atob(text);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

/** A request or message body as bytes, from anything `fetch` or a socket's `send` takes here. */
export async function bodyBytes(body: unknown): Promise<Uint8Array | null> {
  if (body === undefined || body === null) return null;
  if (typeof body === 'string') return new TextEncoder().encode(body);
  if (body instanceof Uint8Array) return body;
  if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (typeof Blob !== 'undefined' && body instanceof Blob) return new Uint8Array(await body.arrayBuffer());
  if (body instanceof URLSearchParams) return new TextEncoder().encode(body.toString());
  throw new TypeError('This request body cannot be sent to a remote home.');
}
