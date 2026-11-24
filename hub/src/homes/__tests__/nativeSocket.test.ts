// @vitest-environment happy-dom
// The Realtime socket a desktop window holds through its native side: it opens, delivers what the native side
// heard in order, sends in order, and closes once, as the browser's WebSocket does for Phoenix.
import { expect, test } from 'vitest';
import type { NativeBridge } from '../native';
import { nativeSocketClass } from '../nativeSocket';

const settle = () => new Promise((r) => setTimeout(r, 0));

test('opens, delivers messages in order, sends in order and closes once', async () => {
  const calls: { command: string; args: any }[] = [];
  const polls: ((v: unknown) => void)[] = [];
  const bridge: NativeBridge = {
    invoke: (command, args) => {
      calls.push({ command, args });
      if (command === 'remote_home_socket_open') return Promise.resolve(7 as any);
      if (command === 'remote_home_socket_next') return new Promise((r) => polls.push(r as (v: unknown) => void));
      return Promise.resolve(null as any);
    },
  };
  const Socket = nativeSocketClass(bridge, 'ref_000000000001');
  const socket = new Socket('wss://vps.example.com/realtime/v1/websocket?apikey=local&vsn=2.0.0');
  const events: string[] = [];
  socket.onopen = () => events.push('open');
  socket.onmessage = (e: MessageEvent) =>
    events.push(`message:${typeof e.data === 'string' ? e.data : new TextDecoder().decode(e.data)}`);
  socket.onclose = (e: CloseEvent) => events.push(`close:${e.code}`);
  expect(socket.readyState).toBe(0);
  await settle();
  expect(calls[0]).toEqual({
    command: 'remote_home_socket_open',
    args: { authRef: 'ref_000000000001', path: '/realtime/v1/websocket?apikey=local&vsn=2.0.0' },
  });
  expect(socket.readyState).toBe(1);

  socket.send('first');
  socket.send(new TextEncoder().encode('second'));
  await settle();
  await settle();
  const sends = calls.filter((c) => c.command === 'remote_home_socket_send').map((c) => c.args);
  expect(sends).toEqual([
    { id: 7, text: 'first' },
    { id: 7, binary: btoa('second') },
  ]);

  polls.shift()!({ messages: [{ text: 'a' }, { binary: btoa('b') }], closed: null });
  await settle();
  polls.shift()!({ messages: [{ text: 'c' }], closed: { code: 1001, reason: 'going away' } });
  await settle();
  expect(events).toEqual(['open', 'message:a', 'message:b', 'message:c', 'close:1001']);
  expect(socket.readyState).toBe(3);
  socket.close();
  expect(events.filter((e) => e.startsWith('close'))).toHaveLength(1);
  expect(() => socket.send('late')).toThrow();
});

test('a socket closed before it opened closes its native side as soon as it opens, and one that fails says so', async () => {
  const calls: string[] = [];
  let open: (id: number) => void = () => {};
  const bridge: NativeBridge = {
    invoke: (command) => {
      calls.push(command);
      if (command === 'remote_home_socket_open') return new Promise((r) => (open = r as (id: number) => void)) as any;
      return Promise.resolve(null as any);
    },
  };
  const Socket = nativeSocketClass(bridge, 'ref_000000000001');
  const socket = new Socket('wss://vps.example.com/realtime/v1/websocket');
  const events: string[] = [];
  socket.onclose = () => events.push('close');
  socket.onopen = () => events.push('open');
  socket.close();
  expect(events).toEqual(['close']);
  open(3);
  await settle();
  expect(calls).toContain('remote_home_socket_close');
  expect(events).toEqual(['close']);

  const failing: NativeBridge = { invoke: () => Promise.reject(new Error('refused')) };
  const Broken = nativeSocketClass(failing, 'ref_000000000001');
  const broken = new Broken('wss://vps.example.com/realtime/v1/websocket');
  const seen: string[] = [];
  broken.onerror = () => seen.push('error');
  broken.onclose = (e: CloseEvent) => seen.push(`close:${e.code}`);
  await settle();
  expect(seen).toEqual(['error', 'close:1006']);
});
