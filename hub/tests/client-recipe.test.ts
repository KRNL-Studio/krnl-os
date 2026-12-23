// @vitest-environment happy-dom
// The recipe on Your AIs and under a new workspace API key (M04, M12, M15): a command to copy for each client.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { ClientRecipe, Recipe } from '../src/agents/ClientRecipe';

let root: ReturnType<typeof createRoot> | undefined;
let host: HTMLElement;
beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

function show(props: { api: string; apiKey?: string; hasDevice?: boolean }) {
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  act(() => root!.render(createElement(ClientRecipe, props)));
}
// Every recipe stays in the page, the ones not chosen hidden, so a check reads only what shows: the chosen recipe.
const block = (label: string) => host.querySelector(`[data-chosen] pre[aria-label="${label}"]`)?.textContent;
const seen = () => {
  const copy = host.cloneNode(true) as HTMLElement;
  for (const r of copy.querySelectorAll('[data-client]:not([data-chosen])')) r.remove();
  return copy.textContent ?? '';
};
const pick = (name: string) =>
  act(() => [...host.querySelectorAll<HTMLElement>('[role="radio"]')].find((r) => r.textContent === name)!.click());

test('both terminal commands start sign-in and only Other apps shows the server instructions', () => {
  show({ api: 'https://os.krnl.studio' });
  expect(block('Claude Code command')).toContain('&& claude mcp login krnl-os');
  expect(seen()).toContain('Your browser opens so you can sign in.');
  expect(seen()).not.toContain('device kit');
  pick('Codex');
  expect(block('Codex command')).toBe('codex mcp add krnl-os --url https://os.krnl.studio/api/mcp');
  expect(seen()).toContain('Your browser opens so you can sign in.');
  pick('Other apps');
  expect(block('server URL')).toBe('https://os.krnl.studio/api/mcp');
  expect(seen()).toContain('Paste this where the app asks for an MCP server.');
  expect(seen()).not.toContain('ChatGPT');
});

test('Cursor has a button that opens it with the address filled in, and the same settings to copy', () => {
  show({ api: 'https://os.krnl.studio' });
  pick('Cursor');
  const link = () => host.querySelector<HTMLAnchorElement>('[data-chosen] a')?.getAttribute('href');
  const config = () => JSON.parse(atob(new URLSearchParams(link()!.split('?')[1]).get('config')!));
  expect(link()).toMatch(/^cursor:\/\/anysphere\.cursor-deeplink\/mcp\/install\?name=krnl-os&config=[\w%]+$/);
  const url = 'https://os.krnl.studio/api/mcp';
  expect(config()).toEqual({ url });
  expect(JSON.parse(block('Cursor settings')!)).toEqual({ mcpServers: { 'krnl-os': { url } } });
  expect(seen()).toContain('Your browser then opens so you can sign in.');
  act(() => root!.unmount());
  show({ api: 'https://os.krnl.studio', apiKey: 'atl_secret' });
  pick('Cursor');
  const headers = { Authorization: 'Bearer atl_secret' };
  expect(config()).toEqual({ url, headers });
  expect(JSON.parse(block('Cursor settings')!)).toEqual({ mcpServers: { 'krnl-os': { url, headers } } });
  expect(seen()).not.toContain('sign in');
});

test("the desktop app's window opens no other app, so there Cursor has only the settings to copy", () => {
  vi.stubGlobal('__KRNL_LOCAL__', {});
  show({ api: 'http://127.0.0.1:47105' });
  pick('Cursor');
  expect(host.querySelector('[data-client="cursor"] a')).toBeNull();
  expect(block('Cursor settings')).toContain('http://127.0.0.1:47105/api/mcp');
  expect(seen()).not.toContain('ChatGPT');
});

test('only Other apps warns about a local address, and the kit note needs a device', () => {
  show({ api: 'http://127.0.0.1:47105', hasDevice: true });
  expect(block('Claude Code command')).toContain('http://127.0.0.1:47105/api/mcp');
  expect(seen()).not.toContain('ChatGPT');
  expect(seen()).toContain('device kit');
  pick('Codex');
  expect(seen()).not.toContain('ChatGPT');
  pick('Other apps');
  expect(seen()).not.toContain('device kit');
  expect(seen()).toContain('claude.ai, ChatGPT and Claude Desktop cannot reach a workspace on this computer.');
});

test('with a new key it opens on the address and the Bearer header, and the commands carry the key', () => {
  show({ api: 'https://os.krnl.studio', apiKey: 'atl_secret' });
  expect(block('server URL')).toBe('https://os.krnl.studio/api/mcp');
  expect(block('header')).toBe('Authorization: Bearer atl_secret');
  pick('Claude Code');
  expect(block('Claude Code command')).toContain('--header "Authorization: Bearer atl_secret"');
  expect(seen()).not.toContain('/mcp in Claude Code');
  expect(seen()).not.toContain('device kit');
  pick('Codex');
  expect(block('line that sets the key for Codex')).toBe('export KRNL_OS_KEY=atl_secret');
  expect(block('Codex command')).toContain('--bearer-token-env-var KRNL_OS_KEY');
  expect(block('Codex command')).not.toContain('atl_secret');
});

test('only a new live grant opens the permission shortcut, even with older pages loading', async () => {
  const { ConnectAI } = await import('../src/agents/ConnectAI');
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  const current = { id: 'current', name: 'Writer', connected: true, createdAt: 2 };
  const older = { id: 'older', name: 'Reader', connected: true, createdAt: 1 };
  const fresh = { id: 'fresh', name: 'claude-code@rog', connected: true, createdAt: 3 };
  const draw = (grants: unknown[]) =>
    act(() =>
      root!.render(
        createElement(ConnectAI, {
          grants: grants as never,
          hasDevice: false,
          onClose: () => {},
          onChoose: (g) => {
            chosen = g.id;
          },
        }),
      ),
    );
  let chosen = '';
  draw([current]);
  draw([current, older]);
  draw([{ ...fresh, connected: false }, current, older]);
  expect(document.body.textContent).toContain('Connect an AI');
  draw([fresh, current, older]);
  expect(document.body.textContent).toContain('Claude Code on rog is connected.');
  act(() => [...document.querySelectorAll('button')].find((b) => b.textContent === 'Choose what it can do')!.click());
  expect(chosen).toBe(fresh.id);
});

test('every recipe takes the same cell, so the box keeps one height and the choice above it never moves', () => {
  // The dialog grew and shrank with each client's recipe and stayed centred, so the choice jumped under the pointer.
  show({ api: 'https://os.krnl.studio' });
  const cell = host.querySelector('[data-slot="client-recipes"]')!;
  const recipes = [...cell.children] as HTMLElement[];
  expect(recipes.map((r) => r.dataset.client)).toEqual(['claude-code', 'codex', 'cursor', 'other']);
  for (const r of recipes) expect(r.className).toContain('col-start-1 row-start-1');
  const shown = () => recipes.filter((r) => !r.className.split(' ').includes('invisible')).map((r) => r.dataset.client);
  expect(shown()).toEqual(['claude-code']);
  pick('Codex');
  expect(shown()).toEqual(['codex']);
  expect([...cell.children]).toEqual(recipes);
});

test('first run can show one recipe without a page or a client switcher', () => {
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  act(() => root!.render(createElement(Recipe, { client: 'codex', api: 'https://os.krnl.studio' })));
  expect(host.querySelectorAll('pre')).toHaveLength(1);
  expect(host.querySelector('pre')?.textContent).toBe('codex mcp add krnl-os --url https://os.krnl.studio/api/mcp');
  expect(host.querySelector('[role="radiogroup"]')).toBeNull();
});
