// @vitest-environment happy-dom
// The @mention list is the chat box's combobox popup: arrow keys move an active option that a screen reader
// is told about through aria-activedescendant.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

vi.mock('../src/backend/react', () => ({
  useQuery: () => [
    { id: 'm1', name: 'Asha', kind: 'human' },
    { id: 'm2', name: 'Bilal', kind: 'human' },
  ],
}));
vi.mock('../src/shell/workspace', () => ({ useWorkspace: () => ({ workspace: { _id: 'w1' } }) }));
vi.mock('../src/agents/useRunAvailability', () => ({ useRunAvailability: () => undefined, useNoRun: () => undefined }));
vi.mock('../src/attachments/useUploads', () => ({
  useAttachLimits: () => null,
  useUploads: () => ({ busy: false, failed: false, ready: [], clear: () => {} }),
  useFileDrop: () => ({ over: false }),
}));
vi.mock('../src/attachments/AttachUI', () => ({ AttachButton: () => null, UploadTray: () => null }));

const { Composer } = await import('../src/chat/Composer');

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const type = (area: HTMLTextAreaElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area, value);
    area.setSelectionRange(value.length, value.length);
    area.dispatchEvent(new Event('input', { bubbles: true }));
  });

test('the mention list is announced as the box’s popup, and the active option follows the arrow keys', async () => {
  await act(async () => root.render(createElement(Composer, { placeholder: 'Message', onSend: async () => {} })));
  const area = host.querySelector('textarea')!;
  expect(area.getAttribute('role')).toBe('combobox');
  expect(area.getAttribute('aria-expanded')).toBe('false');
  expect(area.hasAttribute('aria-controls')).toBe(false);

  await type(area, '@');
  const options = [...host.querySelectorAll<HTMLElement>('[role="option"]')];
  expect(options).toHaveLength(2);
  expect(options[0]!.textContent).toContain('Asha');
  expect(area.getAttribute('aria-expanded')).toBe('true');
  expect(area.getAttribute('aria-controls')).toBe(host.querySelector('[role="listbox"]')!.id);
  expect(area.getAttribute('aria-activedescendant')).toBe(options[0]!.id);
  expect(options.every((o) => o.tabIndex === -1)).toBe(true);

  await act(async () => {
    area.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  });
  expect(area.getAttribute('aria-activedescendant')).toBe(options[1]!.id);
  expect(options[1]!.getAttribute('aria-selected')).toBe('true');

  // No matches: no popup to point at.
  await type(area, '@zzz');
  expect(area.getAttribute('aria-expanded')).toBe('false');
  expect(area.hasAttribute('aria-controls')).toBe(false);
  expect(area.hasAttribute('aria-activedescendant')).toBe(false);
});
