// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { useVisualViewport } from '../src/hooks/use-visual-viewport';

function Composer() {
  useVisualViewport();
  return createElement('textarea');
}

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let viewport: EventTarget & { height: number; scale: number };
let frame: FrameRequestCallback;
const keyboard = () => document.documentElement.hasAttribute('data-keyboard');

function resize(height: number, layout = 844, scale = 1) {
  vi.stubGlobal('innerHeight', layout);
  viewport.height = height;
  viewport.scale = scale;
  window.dispatchEvent(new Event('resize'));
  viewport.dispatchEvent(new Event('resize'));
  frame(0);
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('innerWidth', 390);
  vi.stubGlobal('innerHeight', 844);
  viewport = Object.assign(new EventTarget(), { height: 844, scale: 1 });
  vi.stubGlobal('visualViewport', viewport);
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frame = callback;
    return 1;
  });
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  act(() => root.render(createElement(Composer)));
  frame(0);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

test.each([844, 480])('the keyboard shortens the visual viewport with a %i px layout viewport', (layout) => {
  host.querySelector('textarea')!.focus();
  resize(780, 780);
  expect(keyboard()).toBe(false);
  resize(480, layout);
  expect(keyboard()).toBe(true);
  resize(844);
  expect(keyboard()).toBe(false);
});

test('150% zoom leaves a focused field alone until the keyboard takes space', () => {
  resize(844 / 1.5, 844, 1.5);
  host.querySelector('textarea')!.focus();
  resize(844 / 1.5, 844, 1.5);
  expect(keyboard()).toBe(false);
  resize(480 / 1.5, 844, 1.5);
  expect(keyboard()).toBe(true);
});

test('a rotation replaces the height from before focus, even when a field keeps focus', () => {
  host.querySelector('textarea')!.focus();
  vi.stubGlobal('innerWidth', 844);
  resize(390, 390);
  expect(keyboard()).toBe(false);
  resize(215, 215);
  expect(keyboard()).toBe(true);
  resize(390, 390);
  expect(keyboard()).toBe(false);
});

test('an unfocused window can be resized before the keyboard opens', () => {
  resize(600, 600);
  host.querySelector('textarea')!.focus();
  resize(570, 570);
  expect(keyboard()).toBe(false);
  resize(350, 350);
  expect(keyboard()).toBe(true);
});
