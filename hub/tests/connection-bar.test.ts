// @vitest-environment happy-dom
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, test, vi } from 'vitest';
import { NotAnsweringBar } from '../src/shell/NotAnsweringBar';

const home = vi.hoisted(() => ({ answering: false, retryingAt: null as number | null, retry: vi.fn() }));
vi.mock('../src/backend/react', () => ({ useHomeAnswering: () => home }));

test('one clock updates the visible wait, with one steady announcement and no competing bar', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers({ now: 0 });
  const host = document.createElement('div');
  const root = createRoot(host);
  const tick = vi.spyOn(globalThis, 'setInterval');
  try {
    const render = () => act(() => root.render(h('div', null, h(NotAnsweringBar), h(NotAnsweringBar))));
    home.retryingAt = 10_000;
    render();
    const spoken = host.querySelector('[role=status]')!;
    const first = spoken.textContent;
    expect(first).toContain('Trying again at');
    expect(host.querySelector('[data-slot=not-answering-bar]')).toBeNull();
    expect(host.querySelector('[aria-hidden=true].tabular-nums')?.textContent).toContain('10 s');
    expect(tick).toHaveBeenCalledTimes(1);
    act(() => { vi.advanceTimersByTime(1_000); });
    expect(spoken.textContent).toBe(first);
    expect(host.querySelector('[aria-hidden=true].tabular-nums')?.textContent).toContain('9 s');
    home.retryingAt = null;
    render();
    expect(spoken.textContent).toBe('Cannot reach the server.');
    expect(host.querySelector('[data-slot=rate-limited-bar]')).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    act(() => root.unmount());
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
