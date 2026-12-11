// @vitest-environment happy-dom
// Manage homes stays mounted while closed: a rename left half done, or its error, does not greet the next opening.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createHomeEnv } from '../connection';
import { ManageHomesDialog } from '../ManageHomesDialog';
import { createHomeRegistry, type HomeRegistry } from '../registry';
import { fakeNative } from './fakes';

let root: Root;
let host: HTMLDivElement;
let registry: HomeRegistry;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  localStorage.clear();
  sessionStorage.clear();
  registry = createHomeRegistry(localStorage, { session: sessionStorage });
  registry.add({ name: 'Work VPS', hostType: 'vps', endpointUrl: 'https://vps.example.com', authMode: 'token' });
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const dialog = (open: boolean) =>
  createElement(ManageHomesDialog, {
    open,
    onOpenChange: () => {},
    registry,
    env: createHomeEnv(fakeNative()),
    statuses: {},
  });

const renameBox = () => document.querySelector<HTMLInputElement>('input[aria-label="New name for Work VPS"]');
const buttonNamed = (name: string) =>
  [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === name);

test('a rename left open is gone when the dialog opens again', async () => {
  await act(() => root.render(dialog(true)));
  await act(async () => buttonNamed('Rename')!.click());
  expect(renameBox()).not.toBeNull();

  await act(() => root.render(dialog(false)));
  await act(() => root.render(dialog(true)));
  expect(renameBox()).toBeNull();
  expect(buttonNamed('Rename')).toBeDefined();
});

test('an error from the last rename is gone when the dialog opens again', async () => {
  await act(() => root.render(dialog(true)));
  await act(async () => buttonNamed('Rename')!.click());
  const box = renameBox()!;
  // Longer than a name may be: the registry refuses it, and the dialog shows why.
  await act(async () => {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    set.call(box, 'x'.repeat(61));
    box.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => box.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
  expect(document.querySelector('[role="alert"]')).not.toBeNull();

  await act(() => root.render(dialog(false)));
  await act(() => root.render(dialog(true)));
  expect(document.querySelector('[role="alert"]')).toBeNull();
});
