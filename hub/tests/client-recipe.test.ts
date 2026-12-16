// @vitest-environment happy-dom
// The recipe on Connections and under a new workspace API key (M04, M12, M15): a command to copy for each client.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeAll, expect, test } from 'vitest';
import { ClientRecipe } from '../src/agents/ClientRecipe';

let root: ReturnType<typeof createRoot> | undefined;
let host: HTMLElement;
beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = '';
});

function show(props: { api: string; apiKey?: string }) {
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

test('Claude Code first, with /mcp to sign in; then Codex', () => {
  show({ api: 'https://os.krnl.studio' });
  expect(block('Claude Code command')).toBe('claude mcp add --transport http --scope user krnl-os https://os.krnl.studio/api/mcp');
  expect(seen()).toContain('type /mcp in Claude Code, choose krnl-os and sign in');
  expect(seen()).not.toContain('KRNL OS app');
  pick('Codex');
  expect(block('Codex command')).toBe('codex mcp add krnl-os --url https://os.krnl.studio/api/mcp');
  expect(seen()).toContain('codex mcp login krnl-os');
  pick('Other apps');
  expect(block('server URL')).toBe('https://os.krnl.studio/api/mcp');
  expect(seen()).toContain('claude.ai, Claude Desktop or ChatGPT');
});

test('on this computer the sign-in is reviewed in the app, and no hosted assistant is offered', () => {
  show({ api: 'http://127.0.0.1:47105' });
  expect(block('Claude Code command')).toContain('http://127.0.0.1:47105/api/mcp');
  expect(seen()).toContain('review it in the KRNL OS app');
  pick('Other apps');
  expect(seen()).not.toContain('ChatGPT');
  expect(seen()).toContain('on this computer');
});

test('with a new key it opens on the address and the Bearer header, and the commands carry the key', () => {
  show({ api: 'https://os.krnl.studio', apiKey: 'atl_secret' });
  expect(block('server URL')).toBe('https://os.krnl.studio/api/mcp');
  expect(block('header')).toBe('Authorization: Bearer atl_secret');
  pick('Claude Code');
  expect(block('Claude Code command')).toContain('--header "Authorization: Bearer atl_secret"');
  expect(seen()).not.toContain('/mcp in Claude Code');
  // A computer with the device kit has krnl-os already, key or no key.
  expect(seen()).toContain('Codex would replace it');
  pick('Codex');
  expect(block('line that sets the key for Codex')).toBe('export KRNL_OS_KEY=atl_secret');
  expect(block('Codex command')).toContain('--bearer-token-env-var KRNL_OS_KEY');
  expect(block('Codex command')).not.toContain('atl_secret');
});

test('Connect a client on this computer says what cannot reach it, and where KRNL Cloud is set up (M12)', async () => {
  const { ConnectClient } = await import('../src/agents/ConnectMcp');
  // happy-dom's page is at localhost: KRNL OS on this computer.
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  act(() => root!.render(createElement(ConnectClient, { onClose: () => {} })));
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).toContain('Connect a client');
  expect(dialog.querySelector('pre[aria-label="Claude Code command"]')?.textContent).toBe(
    `claude mcp add --transport http --scope user krnl-os ${window.location.origin}/api/mcp`,
  );
  expect(dialog.textContent).toContain('claude.ai, ChatGPT and Claude Desktop cannot reach it');
  expect(dialog.textContent).toContain('KRNL Cloud (Settings → Sharing)');
  // The note closes the recipe that shows, so a shorter recipe's spare room falls under it rather than above it.
  expect(dialog.querySelector('[data-chosen] > :last-child')?.getAttribute('role')).toBe('note');
});

test('every recipe takes the same cell, so the box keeps one height and the choice above it never moves', () => {
  // The dialog grew and shrank with each client's recipe and stayed centred, so the choice jumped under the pointer.
  show({ api: 'https://os.krnl.studio' });
  const cell = host.querySelector('[data-slot="client-recipes"]')!;
  const recipes = [...cell.children] as HTMLElement[];
  expect(recipes.map((r) => r.dataset.client)).toEqual(['claude-code', 'codex', 'other']);
  for (const r of recipes) expect(r.className).toContain('col-start-1 row-start-1');
  const shown = () => recipes.filter((r) => !r.className.split(' ').includes('invisible')).map((r) => r.dataset.client);
  expect(shown()).toEqual(['claude-code']);
  pick('Codex');
  expect(shown()).toEqual(['codex']);
  expect([...cell.children]).toEqual(recipes);
});
