// @vitest-environment happy-dom
// Deleting for good says what can be undone instead: archiving, except for an issue, which has no archive.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const preview = { name: 'Write the launch checklist', goes: [], files: 0, more: false, pages: [], stays: [] };
vi.mock('../src/backend/react', () => ({ useMutation: () => vi.fn(), useQuery: () => preview }));

const { DeleteForeverDialog } = await import('../src/components/DeleteForeverDialog');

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
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

const description = () => document.querySelector('[data-slot="dialog-description"]')?.textContent;

test('an issue is not offered an archive it does not have', async () => {
  await act(() =>
    root.render(createElement(DeleteForeverDialog, { target: { kind: 'issue', id: 'i1' as never }, open: true, onOpenChange: () => {} })),
  );
  expect(description()).toBe('This cannot be undone.');
});

test('a doc is reminded that archiving can be undone', async () => {
  await act(() =>
    root.render(createElement(DeleteForeverDialog, { target: { kind: 'doc', id: 'd1' as never }, open: true, onOpenChange: () => {} })),
  );
  expect(description()).toBe('This cannot be undone. Archiving can, if you are not sure.');
});
