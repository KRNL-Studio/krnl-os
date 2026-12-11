// @vitest-environment happy-dom
// An App Page's name in its header: Enter and leaving the field save it, Escape puts the saved name back and saves
// nothing (Escape blurs before React re-renders, so the blur used to save the typed name).
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

vi.mock('../src/backend/react', () => ({
  useQuery: () => undefined,
  useMutation: () => async () => '',
  useConvex: () => ({}),
}));

const { PageTitle } = await import('../src/appPages/AppPageRoute');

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

async function mount(onRename: (title: string) => Promise<unknown>) {
  await act(() => root.render(createElement(PageTitle, { title: 'Sales board', readOnly: false, onRename })));
  return host.querySelector<HTMLTextAreaElement>('#app-page-title')!;
}

async function type(field: HTMLTextAreaElement, value: string) {
  await act(async () => {
    field.focus();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function press(field: HTMLTextAreaElement, key: string) {
  await act(async () => {
    field.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });
}

test('Escape puts the saved name back and saves nothing', async () => {
  const onRename = vi.fn(async () => {});
  const field = await mount(onRename);
  await type(field, 'Half typed');
  expect(field.value).toBe('Half typed');
  await press(field, 'Escape');
  expect(onRename).not.toHaveBeenCalled();
  expect(field.value).toBe('Sales board');
  expect(document.activeElement).not.toBe(field);
});

test('Enter still saves the typed name, also after an Escape earlier', async () => {
  const onRename = vi.fn(async () => {});
  const field = await mount(onRename);
  await type(field, 'Scrapped');
  await press(field, 'Escape');
  await type(field, 'Pipeline');
  await press(field, 'Enter');
  expect(onRename).toHaveBeenCalledTimes(1);
  expect(onRename).toHaveBeenCalledWith('Pipeline');
});

test('leaving the field saves the typed name', async () => {
  const onRename = vi.fn(async () => {});
  const field = await mount(onRename);
  await type(field, '  Pipeline  ');
  await act(async () => field.blur());
  expect(onRename).toHaveBeenCalledWith('Pipeline');
});
