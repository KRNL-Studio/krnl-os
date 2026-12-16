// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { Doc } from '../convex/_generated/dataModel';
import { DocProperties } from '../src/docs/DocProperties';

const save = vi.fn();
vi.mock('../src/backend/react', () => ({ useMutation: () => save, useQuery: () => undefined }));

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;

function show(tag: string, metadataVersion: number) {
  const doc = { _id: 'page', tags: [tag], metadataVersion } as Doc<'docs'>;
  return act(() => root.render(createElement(DocProperties, { doc, canEdit: true, onSettings: vi.fn() })));
}

const trigger = () => host.querySelector<HTMLButtonElement>('[data-slot="popover-trigger"]')!;

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  save.mockClear();
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  await show('initial', 3);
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
