// @vitest-environment happy-dom
// The window that asks for a name, for a folder and for an app: it saves the name without the spaces round it, once, and a name that
// could not be saved stays in it.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { NameDialog } from '../src/components/NameDialog';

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
});

const field = () => document.querySelector<HTMLInputElement>('#name-dialog')!;
const button = (name: string) => [...document.querySelectorAll('button')].find((b) => b.textContent === name)!;
const type = (value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field(), value);
    field().dispatchEvent(new Event('input', { bubbles: true }));
  });
async function mount(onSave: (name: string) => Promise<unknown>) {
  const onClose = vi.fn();
  await act(() => root.render(createElement(NameDialog, { title: 'Rename app', label: 'App name', verb: 'Rename', value: 'Sales', onSave, onClose })));
  return onClose;
}

test('it starts with the name there is, and saves the new one', async () => {
  const onSave = vi.fn(async () => {});
  const onClose = await mount(onSave);
  expect(field().value).toBe('Sales');
  await type('  Pipeline  ');
  await act(async () => button('Rename').click());
  expect(onSave).toHaveBeenCalledExactlyOnceWith('Pipeline');
  expect(onClose).toHaveBeenCalledOnce();
});

test('a name of nothing but spaces cannot be saved, and Cancel saves nothing', async () => {
  const onSave = vi.fn(async () => {});
  const onClose = await mount(onSave);
  await type('   ');
  expect(button('Rename').disabled).toBe(true);
  await act(async () => button('Cancel').click());
  expect(onSave).not.toHaveBeenCalled();
  expect(onClose).toHaveBeenCalledOnce();
});

test('a name that could not be saved stays in the window', async () => {
  const onClose = await mount(async () => {
    throw new Error('Taken');
  });
  await type('Pipeline');
  await act(async () => button('Rename').click());
  expect(onClose).not.toHaveBeenCalled();
  expect(field().value).toBe('Pipeline');
  expect(button('Rename').disabled).toBe(false);
});
