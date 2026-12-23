// @vitest-environment happy-dom
import { act, createElement as h } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { UserRound } from 'lucide-react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../src/components/ui/dropdown-menu';

let host: HTMLDivElement;
let root: Root;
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

test('typing the first letters of an item finds it, past its icon and through a space', async () => {
  const picked = vi.fn();
  // As an item reads in the app: an icon, a space, then its words.
  const item = (name: string) => h(DropdownMenuItem, { key: name, onClick: () => picked(name) }, h(UserRound), ' ', name);
  await act(() =>
    root.render(
      h(
        DropdownMenu,
        { defaultOpen: true },
        h(DropdownMenuTrigger, null, 'Status'),
        h(DropdownMenuContent, null, ['Triage', 'In progress', 'In review', 'Done'].map(item)),
      ),
    ),
  );
  const press = (key: string) =>
    act(async () => {
      (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    });
  await act(() => document.querySelector<HTMLElement>('[role=menuitem]')!.focus());
  for (const key of 'in r') await press(key);
  expect(picked).not.toHaveBeenCalled();
  expect(document.activeElement?.textContent).toBe(' In review');
});
