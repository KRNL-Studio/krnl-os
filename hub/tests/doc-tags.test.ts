// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { Doc } from '../shared/api';
import { DocProperties } from '../src/docs/DocProperties';
import { useTagEditor } from '../src/docs/useTagEditor';

const save = vi.fn();
vi.mock('../src/backend/react', () => ({ useMutation: () => save, useQuery: () => undefined }));

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;

function Properties({ doc }: { doc: Doc<'docs'> }) {
  return createElement(DocProperties, { doc, canEdit: true, writing: [], tagEditor: useTagEditor(), onSettings: vi.fn() });
}

function show(tag: string, metadataVersion: number) {
  const doc = { _id: 'page', tags: [tag], metadataVersion, updatedAt: 0 } as Doc<'docs'>;
  return act(() => root.render(createElement(Properties, { doc })));
}

const trigger = () => host.querySelector<HTMLButtonElement>('[data-slot="popover-trigger"]')!;
const line = () => host.querySelector<HTMLButtonElement>('[aria-controls="doc-properties"]')!;

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  save.mockClear();
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  await show('initial', 3);
  await act(async () => line().click());
  await act(async () => trigger().click());
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

test('closing untouched tags after a refresh keeps the other edit', async () => {
  await show('remote', 4);
  await act(async () => trigger().click());
  expect(trigger().textContent).toBe('remote');
  expect(save).not.toHaveBeenCalled();
});

test('saving an edited draft after a refresh uses the version from opening', async () => {
  await act(() => document.querySelector<HTMLButtonElement>('[aria-label="Remove initial"]')!.click());
  await show('remote', 4);
  const input = document.querySelector<HTMLInputElement>('[placeholder="Add a tag"]')!;
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
  expect(save).toHaveBeenCalledExactlyOnceWith({ docId: 'page', tags: [], expectedMetadataVersion: 3 });
});

const field = () => document.querySelector<HTMLInputElement>('[placeholder="Add a tag"]')!;

async function append(text: string) {
  await act(() => {
    const input = field();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, input.value + text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function enter() {
  await act(async () => {
    field().focus();
    field().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
}

test('a refused save returns keyboard focus to the tags button', async () => {
  const pending = Promise.withResolvers<void>();
  save.mockReturnValueOnce(pending.promise);
  await append(', mine');
  await show('remote', 4);
  await enter();
  expect(save).toHaveBeenCalledOnce();
  await act(async () => pending.reject(new Error('The page changed')));
  expect(document.activeElement === trigger()).toBe(true);
});

test('adding tags keeps a saved tag with a comma intact', async () => {
  await act(async () => trigger().click());
  await show('design, QA', 4);
  await act(async () => trigger().click());
  await append(', mine, draft');
  await enter();
  expect(save).toHaveBeenCalledExactlyOnceWith({
    docId: 'page',
    tags: ['design, QA', 'mine', 'draft'],
    expectedMetadataVersion: 4,
  });
});
