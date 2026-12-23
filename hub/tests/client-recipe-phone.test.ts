// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';

vi.mock('../src/hooks/use-mobile', () => ({ useIsMobile: () => true }));
const { ClientRecipe } = await import('../src/agents/ClientRecipe');

let root: ReturnType<typeof createRoot> | undefined;
beforeAll(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true));
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = '';
});

test('on a phone the choice of client fills the width (spec 3.7)', () => {
  const host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  act(() => root!.render(createElement(ClientRecipe, { api: 'https://os.krnl.studio' })));
  const track = host.querySelector<HTMLElement>('[data-slot="segmented"]')!;
  expect(track.hasAttribute('data-block')).toBe(true);
  expect(track.className).toContain('w-full');
  expect(track.className).not.toContain('justify-self-start');
});
