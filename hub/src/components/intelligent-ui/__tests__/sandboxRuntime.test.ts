// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"enableJavaScriptEvaluation":true,"suppressInsecureJavaScriptEnvironmentWarning":true}}
// Runs KRNL's sandbox runtime itself (the script in public/widget-sandbox.html) in a DOM, and talks to it
// the way the host does: one connect with a port, then only the port.
import { afterAll, expect, test } from 'vitest';
import { BRIDGE_PROTOCOL, SANDBOX_RUNTIME, connectMessage, createNonce } from '../widgetBridge';

const settle = () => new Promise((r) => setTimeout(r, 10));
const ports: MessagePort[] = [];
afterAll(() => ports.forEach((p) => p.close()));

declare global {
  interface Window {
    krnlWidget: { onData(fn: (r: unknown) => void): void; requestAction(a: unknown): Promise<{ ok: boolean; error?: string }> };
    seen?: unknown[];
  }
}

test('the runtime connects once, mounts the widget, runs its scripts, and talks only over the port', async () => {
  document.head.innerHTML = '<style id="krnl-theme"></style>';
  // The runtime is a script string by design: it is what the sandbox document runs.
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  new Function(SANDBOX_RUNTIME)();
  expect(typeof window.krnlWidget.requestAction).toBe('function');

  // Before it is connected, a widget cannot ask for anything.
  expect(await window.krnlWidget.requestAction({ type: 'open_url', url: '/x' })).toEqual({ ok: false, error: 'The widget is not connected yet.' });

  const nonce = createNonce();
  const stranger = new MessageChannel();
  const channel = new MessageChannel();
  ports.push(stranger.port1, stranger.port2, channel.port1, channel.port2);
  const fromStranger: unknown[] = [];
  stranger.port1.onmessage = (e) => fromStranger.push(e.data);
  const inbox: Record<string, unknown>[] = [];
  channel.port1.onmessage = (e) => inbox.push(e.data as Record<string, unknown>);

  // A connect from anything but the parent is ignored.
  window.dispatchEvent(new MessageEvent('message', { data: connectMessage(nonce), source: {} as Window, ports: [stranger.port2] }));
  await settle();
  expect(fromStranger).toEqual([]);

  // The parent's connect is taken, and answered with ready over the port.
  window.dispatchEvent(new MessageEvent('message', { data: connectMessage(nonce), source: window, ports: [channel.port2] }));
  await settle();
  expect(inbox).toEqual([{ protocol: BRIDGE_PROTOCOL, nonce, type: 'ready' }]);

  // A second connect, even from the parent, changes nothing.
  window.dispatchEvent(new MessageEvent('message', { data: connectMessage(nonce), source: window, ports: [stranger.port2] }));
  await settle();
  expect(fromStranger).toEqual([]);

  // init: the markup goes into the body and its inline scripts run, in order, with the reads in hand.
  inbox.length = 0;
  const html = `<p id="w">Widget</p><script>window.seen = [document.getElementById('w').textContent]; window.krnlWidget.onData(function (r) { window.seen.push(r.n.value); });</script>`;
  const theme = { mode: 'dark', tokens: {}, css: ':root{--x:1}' };
  channel.port1.postMessage({ protocol: BRIDGE_PROTOCOL, nonce, type: 'init', html, reads: { n: { kind: 'value', value: 7 } }, theme });
  await settle();
  expect(document.getElementById('w')?.textContent).toBe('Widget');
  expect(window.seen).toEqual(['Widget', 7]);
  expect(document.getElementById('krnl-theme')?.textContent).toBe(':root{--x:1}');
  expect(document.documentElement.getAttribute('data-theme')).toBe('dark');

  // A second init is ignored; data with the wrong nonce is ignored; data with the right one arrives.
  channel.port1.postMessage({ protocol: BRIDGE_PROTOCOL, nonce, type: 'init', html: '<p id="again"></p>', reads: {}, theme });
  channel.port1.postMessage({ protocol: BRIDGE_PROTOCOL, nonce: createNonce(), type: 'data', reads: { n: { kind: 'value', value: 99 } } });
  channel.port1.postMessage({ protocol: BRIDGE_PROTOCOL, nonce, type: 'data', reads: { n: { kind: 'value', value: 8 } } });
  await settle();
  expect(document.getElementById('again')).toBeNull();
  expect(window.seen).toEqual(['Widget', 7, 8]);

  // An action request goes over the port and its answer comes back the same way.
  inbox.length = 0;
  const answer = window.krnlWidget.requestAction({ type: 'open_url', url: '/w/x' });
  await settle();
  const request = inbox.find((m) => m.type === 'requestAction')!;
  expect(request).toMatchObject({ protocol: BRIDGE_PROTOCOL, nonce, requestId: 'a2', action: { type: 'open_url', url: '/w/x' } });
  channel.port1.postMessage({ protocol: BRIDGE_PROTOCOL, nonce, type: 'actionResult', requestId: request.requestId, ok: true });
  expect(await answer).toEqual({ ok: true, error: undefined });
});
