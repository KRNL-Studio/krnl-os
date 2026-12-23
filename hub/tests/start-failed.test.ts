// @vitest-environment happy-dom
// Nobody sees a blank page: when one of the app's own files does not load, the page says so and offers Reload.
import { beforeAll, beforeEach, expect, test } from 'vitest';
import { watchStart } from '../src/startFailed';

beforeAll(watchStart);
beforeEach(() => (document.body.innerHTML = '<div id="root"></div>'));

const root = () => document.getElementById('root')!;
const missing = (tag: string, type = '') => {
  const file = document.body.appendChild(Object.assign(document.createElement(tag), { type }));
  file.dispatchEvent(new Event('error'));
};

test('the first file, or one it cannot run without, is missing', () => {
  missing('script', 'module');
  expect(root().getAttribute('role')).toBe('alert');
  expect(root().querySelector('p')!.textContent).toBe('This page could not load. Reload to open it');
  const reload = root().querySelector('button')!;
  expect(reload.textContent).toBe('Reload');
  expect(reload.disabled).toBe(false);
});

// On the window's ground the paper's ink cannot be seen: the page looked empty.
test.each([true, false])('it takes the ink of what it stands on, in the app (%s) or not', (inside) => {
  document.documentElement.toggleAttribute('data-frame', inside);
  missing('script', 'module');
  expect(root().dataset.surface).toBe(inside ? 'frame' : undefined);
  expect(root().classList).toContain('text-foreground');
  document.documentElement.removeAttribute('data-frame');
});

test('a picture, or a script the app can do without, says nothing', () => {
  missing('img');
  missing('script');
  expect(root().childElementCount).toBe(0);
});

test('a page that is already there stays', () => {
  root().innerHTML = '<main>KRNL OS</main>';
  missing('script', 'module');
  expect(root().textContent).toBe('KRNL OS');
});
