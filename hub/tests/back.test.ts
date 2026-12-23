// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Link, Navigate, Route, Routes } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { useEscapeGoesBack, useGoBack } from '../src/lib/back';

function RoomCode() {
  const back = useGoBack();
  useEscapeGoesBack(back);
  return createElement('button', { onClick: back }, 'Back');
}

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function renderFrom(path: string) {
  window.history.replaceState(null, '', path);
  await act(() =>
    root.render(
      createElement(
        BrowserRouter,
        null,
        createElement(
          Routes,
          null,
          createElement(Route, { path: '/', element: 'Home' }),
          createElement(Route, {
            path: '/handoff',
            element: createElement(Navigate, { to: '/join/ABCD1234', replace: true }),
          }),
          createElement(Route, { path: '/inbox', element: createElement(Link, { to: '/join' }, 'Join') }),
          createElement(Route, { path: '/join/:code?', element: createElement(RoomCode) }),
        ),
      ),
    ),
  );
}

test.each(['Back', 'Escape'])('%s returns home when the sign-in hand-off replaced the first entry', async (action) => {
  const go = vi.spyOn(window.history, 'go').mockImplementation(() => {});
  await renderFrom('/handoff');
  expect(window.location.pathname).toBe('/join/ABCD1234');

  await act(() => {
    const button = host.querySelector('button')!;
    if (action === 'Back') button.click();
    else button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });

  expect(window.location.pathname).toBe('/');
  expect(go).not.toHaveBeenCalled();
});

test('Back returns to the previous in-app screen after a push', async () => {
  const go = vi.spyOn(window.history, 'go').mockImplementation(() => {});
  await renderFrom('/inbox');
  await act(() => host.querySelector('a')!.click());
  expect(window.location.pathname).toBe('/join');
  await act(() => host.querySelector('button')!.click());
  expect(go).toHaveBeenCalledExactlyOnceWith(-1);
});
