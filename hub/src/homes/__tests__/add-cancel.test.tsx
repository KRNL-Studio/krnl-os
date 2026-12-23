// @vitest-environment happy-dom
// Add remote home: once Add home is pressed, the token is on its way and the home will be added. Cancel, Escape and
// a click outside used to close the dialog anyway, and the home was still added and opened a moment later. The
// dialog now stays until the add has finished.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { AddHomeDialog } from '../AddHomeDialog';
import type { HomeEnv } from '../connection';
import { createHomeRegistry, type HomeRegistry } from '../registry';

let root: Root;
let host: HTMLDivElement;
let registry: HomeRegistry;
let finishSave: () => void;
const onOpenChange = vi.fn();
const onAdded = vi.fn();

const env = {
  bridge: {
    invoke: async (command: string) => (command === 'remote_home_probe' ? { ok: true, homeAuth: 'token' } : null),
  },
  apiBase: '',
  vault: {
    save: () =>
      new Promise<void>((resolve) => {
        finishSave = resolve;
      }),
    forget: async () => {},
    redeem: async () => {},
  },
} as unknown as HomeEnv;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  localStorage.clear();
  sessionStorage.clear();
  onOpenChange.mockReset();
  onAdded.mockReset();
  registry = createHomeRegistry(localStorage, { session: sessionStorage });
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const fill = async (id: string, value: string) => {
  const el = document.getElementById(id) as HTMLInputElement;
  expect(el, id).not.toBeNull();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
};
const buttonNamed = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === name);

test('the dialog stays while a home is being added', async () => {
  await act(async () =>
    root.render(createElement(AddHomeDialog, { open: true, onOpenChange, registry, env, onAdded })),
  );
  await fill('home-url', 'https://vps.example.com');
  await act(async () => buttonNamed('Continue')!.click());
  await fill('home-name', 'Work VPS');
  await fill('home-token', 'vps-admin-token-0123456789abcdefghij');
  const form = document.getElementById('home-name')!.closest('form')!;
  await act(async () => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
  expect(buttonNamed('Adding…')).toBeDefined();

  // Cancel waits, and Escape does not close it either.
  expect(buttonNamed('Cancel')?.disabled).toBe(true);
  await act(async () => {
    document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
  expect(onOpenChange).not.toHaveBeenCalledWith(false, expect.anything());
  expect(onOpenChange).not.toHaveBeenCalledWith(false);

  // Once it is added, the dialog closes and the home opens, as before.
  await act(async () => finishSave());
  expect(onOpenChange).toHaveBeenCalledWith(false);
  expect(onAdded).toHaveBeenCalledTimes(1);
});

test('Cancel closes the dialog when nothing is being added', async () => {
  await act(async () =>
    root.render(createElement(AddHomeDialog, { open: true, onOpenChange, registry, env, onAdded })),
  );
  await act(async () => buttonNamed('Cancel')!.click());
  expect(onOpenChange).toHaveBeenCalledWith(false);
});
