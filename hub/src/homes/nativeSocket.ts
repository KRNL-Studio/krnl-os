/* A WebSocket for Realtime that the desktop app's native side holds open to a remote home (krnl-desktop
   src/remote_homes.rs). realtime-js takes it as its `transport`: it behaves as the browser's WebSocket for
   what Phoenix uses (readyState, send, close and the four handlers). Messages are fetched with a long poll,
   so no event permission is needed, and sends go out one after another, in order.

   Every call names this page (PAGE_ID): the native side answers only the page that opened a socket, and
   closes a window's sockets when its page goes. The open names the home's address too, which the native side
   checks against the one its token was saved for. */
import type { WebSocketLikeConstructor } from '@supabase/realtime-js';
import { bodyBytes, fromBase64, PAGE_ID, toBase64, type NativeBridge } from './native';

type Frame = { text?: string; binary?: string };
type Next = { messages: Frame[]; closed?: { code: number; reason: string } | null };

const CONNECTING = 0;
const OPEN = 1;
const CLOSING = 2;
const CLOSED = 3;

export function nativeSocketClass(
  bridge: NativeBridge,
  home: { authRef: string; endpoint: string },
): WebSocketLikeConstructor {
  const page = PAGE_ID;
  return class NativeSocket {
    static readonly CONNECTING = CONNECTING;
    static readonly OPEN = OPEN;
    static readonly CLOSING = CLOSING;
    static readonly CLOSED = CLOSED;
    readonly CONNECTING = CONNECTING;
    readonly OPEN = OPEN;
    readonly CLOSING = CLOSING;
    readonly CLOSED = CLOSED;
    readyState = CONNECTING;
    readonly url: string;
    readonly protocol = '';
    binaryType = 'arraybuffer';
    bufferedAmount = 0;
    extensions = '';
    onopen: ((this: unknown, ev: Event) => unknown) | null = null;
    onmessage: ((this: unknown, ev: MessageEvent) => unknown) | null = null;
    onclose: ((this: unknown, ev: CloseEvent) => unknown) | null = null;
    onerror: ((this: unknown, ev: Event) => unknown) | null = null;
    private id: number | null = null;
    private sending: Promise<unknown> = Promise.resolve();
    private readonly listeners = new Map<string, Set<EventListener>>();

    constructor(address: string | URL) {
      this.url = String(address);
      const target = new URL(this.url);
      const opening = bridge.invoke<number>('remote_home_socket_open', {
        page,
        authRef: home.authRef,
        endpoint: home.endpoint,
        path: target.pathname + target.search,
      });
      void opening.then(
        (id) => {
          if (this.readyState !== CONNECTING) {
            void bridge.invoke('remote_home_socket_close', { page, id }).catch(() => {});
            return;
          }
          this.id = id;
          this.readyState = OPEN;
          this.fire('open', new Event('open'));
          void this.pump(id);
        },
        () => {
          this.fire('error', new Event('error'));
          this.finish(1006, 'Could not connect');
        },
      );
    }

    private async pump(id: number) {
      while (this.readyState === OPEN && this.id === id) {
        let next: Next;
        try {
          next = await bridge.invoke<Next>('remote_home_socket_next', { page, id });
        } catch {
          if (this.readyState === OPEN) this.fire('error', new Event('error'));
          return this.finish(1006, 'Connection lost');
        }
        for (const frame of next.messages ?? []) {
          if (this.readyState !== OPEN) return;
          const data = frame.binary !== undefined ? fromBase64(frame.binary).buffer : (frame.text ?? '');
          this.fire('message', new MessageEvent('message', { data }));
        }
        if (next.closed) return this.finish(next.closed.code, next.closed.reason);
      }
    }

    send(data: string | ArrayBufferLike | Blob | ArrayBufferView) {
      if (this.readyState !== OPEN || this.id === null)
        throw new DOMException('The socket is not open.', 'InvalidStateError');
      const id = this.id;
      this.sending = this.sending
        .then(async () => {
          if (typeof data === 'string') return bridge.invoke('remote_home_socket_send', { page, id, text: data });
          const bytes = await bodyBytes(data);
          return bridge.invoke('remote_home_socket_send', { page, id, binary: toBase64(bytes ?? new Uint8Array()) });
        })
        .catch(() => {});
    }

    close(code = 1000, reason = '') {
      if (this.readyState === CLOSING || this.readyState === CLOSED) return;
      const id = this.id;
      this.readyState = CLOSING;
      if (id === null) return this.finish(code, reason);
      void this.sending
        .then(() => bridge.invoke('remote_home_socket_close', { page, id }))
        .catch(() => {})
        .finally(() => this.finish(code, reason));
    }

    addEventListener(type: string, listener: EventListener) {
      let set = this.listeners.get(type);
      if (!set) this.listeners.set(type, (set = new Set()));
      set.add(listener);
    }

    removeEventListener(type: string, listener: EventListener) {
      this.listeners.get(type)?.delete(listener);
    }

    dispatchEvent(event: Event) {
      this.fire(event.type, event);
      return true;
    }

    private finish(code: number, reason: string) {
      if (this.readyState === CLOSED) return;
      this.readyState = CLOSED;
      this.id = null;
      this.fire('close', new CloseEvent('close', { code, reason, wasClean: code === 1000 }));
    }

    private fire(type: string, event: Event) {
      const handler = (this as unknown as Record<string, ((ev: Event) => unknown) | null>)[`on${type}`];
      handler?.call(this, event);
      for (const l of [...(this.listeners.get(type) ?? [])]) l.call(this, event);
    }
  };
}
