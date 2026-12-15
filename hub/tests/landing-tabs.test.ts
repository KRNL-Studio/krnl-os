// @vitest-environment happy-dom
// The landing page's tab lists (the rooms tour and Before / With KRNL OS) take the arrow keys, Home and End, as the
// tabs pattern has them, and only the chosen tab is in the Tab order. They had tab roles and no keys.
import { act, createElement as h } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Rooms } from '../src/pages/landing/Rooms';
import { nextTab } from '../src/pages/landing/tabKeys';

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const tabs = () => [...host.querySelectorAll<HTMLElement>('[role="tab"]')];
const chosen = () => tabs().findIndex((t) => t.getAttribute('aria-selected') === 'true');
const press = (el: HTMLElement, key: string) =>
  act(async () => {
    el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });

describe('landing tab lists', () => {
  test('the keys move round the list', () => {
    expect(nextTab('ArrowRight', 4, 5)).toBe(0);
    expect(nextTab('ArrowLeft', 0, 5)).toBe(4);
    expect(nextTab('Home', 3, 5)).toBe(0);
    expect(nextTab('End', 1, 5)).toBe(4);
    expect(nextTab('a', 1, 5)).toBeNull();
  });

  test('the rooms tour: arrows choose and focus the next room, and one tab is in the Tab order', async () => {
    await act(async () => root.render(h(Rooms)));
    expect(chosen()).toBe(0);
    expect(tabs().map((t) => t.tabIndex)).toEqual([0, -1, -1, -1, -1]);

    await press(tabs()[0], 'ArrowRight');
    expect(chosen()).toBe(1);
    expect(document.activeElement).toBe(tabs()[1]);
    expect(tabs()[1].tabIndex).toBe(0);

    await press(tabs()[1], 'End');
    expect(chosen()).toBe(4);
    await press(tabs()[4], 'ArrowRight');
    expect(chosen()).toBe(0);
    expect(document.activeElement).toBe(tabs()[0]);
  });
});
