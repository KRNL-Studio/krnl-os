// @vitest-environment happy-dom
// M10: when the desktop's core finds its port taken and moves (krnl-desktop port.rs), its /api/config says where it
// was, and the Connections page and Settings, Devices tell the person to reconnect their MCP clients.
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const { PortMovedNotice } = await import('../src/agents/PortMoved');
const { HomesContext } = await import('../src/homes/context');

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
let fetched: string[];

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  fetched = [];
  localStorage.clear();
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

/** The notice in the Local home of the desktop window, or hosted, with `/api/config` answering `config`. */
async function render(config: object, where: 'local' | 'hosted' = 'local') {
  if (where === 'local') vi.stubGlobal('__KRNL_LOCAL__', { token: 't', platform: 'linux' });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      fetched.push(url);
      return new Response(JSON.stringify(config), { status: 200 });
    }),
  );
  const home = { home: { id: where === 'local' ? 'local' : 'vps-1', hostType: where === 'local' ? 'local' : 'vps' } };
  await act(() => root.render(h(HomesContext.Provider, { value: home as never }, h(PortMovedNotice))));
  // The answer arrives once the fetch and its body have settled.
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
}

const text = () => host.textContent ?? '';

test('says the new address and the old port, and asks to reconnect MCP clients', async () => {
  await render({ realtime: { url: 'x', key: 'local' }, movedFrom: 'http://127.0.0.1:4321' });
  expect(fetched).toEqual(['/api/config']);
  expect(host.querySelector('[role="status"]')).not.toBeNull();
  expect(text()).toContain(`The address changed to ${window.location.origin}/api/mcp because port 4321 was taken.`);
  expect(text()).toContain('Reconnect your MCP clients.');
});

test('says nothing when the port has not moved', async () => {
  await render({ realtime: { url: 'x', key: 'local' } });
  expect(fetched).toEqual(['/api/config']);
  expect(text()).toBe('');
});

test('is never asked for outside the Local home of the desktop window', async () => {
  await render({ movedFrom: 'http://127.0.0.1:4321' }, 'hosted');
  expect(fetched).toEqual([]);
  expect(text()).toBe('');
});

test('stays closed for that move once closed, and comes back for the next one', async () => {
  await render({ movedFrom: 'http://127.0.0.1:4321' });
  const close = host.querySelector('button[aria-label="Close"]') as HTMLButtonElement;
  await act(() => close.click());
  expect(text()).toBe('');
  await act(() => root.unmount());
  root = createRoot(host);
  await render({ movedFrom: 'http://127.0.0.1:4321' });
  expect(text()).toBe('');
  await act(() => root.unmount());
  root = createRoot(host);
  await render({ movedFrom: 'http://127.0.0.1:5555' });
  expect(text()).toContain('because port 5555 was taken');
});
