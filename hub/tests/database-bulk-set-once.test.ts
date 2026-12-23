// @vitest-environment happy-dom
// Bulk Set property writes a value once. Its value buttons stayed live while the write ran, so a double click on
// "Checked" wrote it twice, with two toasts and two Undos.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';

const { BulkBar } = await import('../src/databases/BulkActions');
const { TooltipProvider } = await import('../src/components/ui/tooltip');

let root: ReturnType<typeof createRoot>;
beforeAll(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true));
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = '';
});

const button = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === name);

test('a double click on a value writes it once', async () => {
  let finish = () => {};
  const onSet = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
  const host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  await act(async () =>
    root.render(
      createElement(
        TooltipProvider,
        null,
        createElement(BulkBar, {
          count: 2,
          properties: [{ id: 'p1', name: 'Done', type: 'checkbox' }] as never,
          members: [],
          editable: true,
          onSet,
          onArchive: async () => {},
          onDuplicate: async () => {},
          onClear: () => {},
        }),
      ),
    ),
  );
  await act(async () => button('Set property')!.click());
  await act(async () => button('Done')!.click());
  await act(async () => {
    button('Checked')!.click();
    button('Checked')!.click();
  });
  await act(async () => button('Checked')?.click());
  expect(onSet).toHaveBeenCalledTimes(1);
  await act(async () => finish());
  expect(button('Checked')).toBeUndefined();
});
