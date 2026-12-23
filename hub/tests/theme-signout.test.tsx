// @vitest-environment happy-dom
/* Signing out on purpose leaves nothing of the themes someone made (src/auth/signedOut.ts): not here, not in a tab beside this one, and
   not when a page that was making one goes afterwards. */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { Theme } from '../src/theme/contract';

vi.mock('../src/export/staging', () => ({ forgetExports: vi.fn(async () => {}) }));

const put = vi.fn(async () => {});
const HASH = 'b'.repeat(64);
let root: Root;
/** What a page that is still open does with a theme: it wears it, keeps its picture, and goes while another is being made. */
let carryOn: () => Promise<void>;
let left: () => (string | null)[];

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('caches', { open: async () => ({ put }), delete: async () => true });
  localStorage.clear();
  put.mockClear();
  vi.resetModules();
  const { useMaker } = await import('../src/shell/make/useMaker');
  const { takeApart } = await import('../src/theme/made/make');
  const { wear } = await import('../src/theme/made/wear');
  const { DRAFT, WORN } = await import('../src/theme/worn');
  const { dark } = await import('../src/theme/builtins');
  const { applyTheme } = await import('../src/theme/resolver');
  const { keepPicture } = await import('../src/world/pictures');
  const made: Theme = { ...dark, id: 'made-1', name: 'Mine', own: { css: 'h1 { rotate: 1deg }' } };
  const begin = takeApart(dark, 'made-2', 'Mine');
  let rename = () => {};
  const Making = () => {
    const { change } = useMaker(begin, true);
    rename = () => change({ name: 'Half made' }, 'name');
    return null;
  };
  root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(() => root.render(<Making />));
  await act(() => rename());
  left = () => [localStorage.getItem(DRAFT), localStorage.getItem(WORN)];
  carryOn = async () => {
    window.dispatchEvent(new Event('pagehide'));
    await act(() => root.unmount());
    applyTheme(made);
    wear();
    await keepPicture(HASH, new Blob(['a']));
  };
});
afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

test('a session that only runs out keeps all of it', async () => {
  await carryOn();
  expect(left()).toEqual([expect.stringContaining('Half made'), expect.stringContaining('rotate')]);
  expect(put).toHaveBeenCalled();
});

test('after signing out, the page that goes writes nothing down again', async () => {
  const { forgetPerson } = await import('../src/auth/forget');
  await forgetPerson();
  await carryOn();
  expect(left()).toEqual([null, null]);
  expect(put).not.toHaveBeenCalled();
});

test('nor does a tab beside the one that signed out', async () => {
  // The other tab empties what they share, and says so with a time.
  window.dispatchEvent(new StorageEvent('storage', { key: 'something else' }));
  window.dispatchEvent(new StorageEvent('storage', { key: 'atlas.memoryForgotten' }));
  await carryOn();
  expect(left()).toEqual([null, null]);
  expect(put).not.toHaveBeenCalled();
});
