// @vitest-environment happy-dom
// The issues bulk bar sends one change at a time: a double click on a popover's button sends it once, not twice
// with two Undos.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const calls = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock('../src/backend/react', () => ({
  useMutation: () => Object.assign(calls.fn, { withOptimisticUpdate: () => calls.fn }),
  useQuery: () => undefined,
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../src/shell/workspace', () => ({
  useWorkspace: () => ({
    workspace: { _id: 'w1' },
    projects: [
      { project: { _id: 'p1', name: 'Site', status: 'active' } },
      { project: { _id: 'p2', name: 'App', status: 'active' } },
    ],
  }),
}));
vi.mock('../src/folders/model', () => ({ useFolders: () => ({ flat: [] }) }));
vi.mock('../src/issues/pickers', () => ({ AssigneePicker: () => null }));

const { IssueBulkBar } = await import('../src/issues/IssueBulkBar');

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  // Never answers, so the first change is still on its way when the second click lands.
  calls.fn.mockReset().mockReturnValue(new Promise(() => {}));
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const buttonNamed = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === name);

async function render() {
  await act(() =>
    root.render(
      createElement(
        MemoryRouter,
        null,
        createElement(IssueBulkBar, {
          projectId: 'p1' as never,
          checked: [
            { id: 'i1' as never, key: 'SIT-1' },
            { id: 'i2' as never, key: 'SIT-2' },
          ],
          labels: [],
          matching: 2,
          onSelectAll: () => {},
          onJob: () => {},
          onClear: () => {},
        }),
      ),
    ),
  );
}

async function doubleClick(button: HTMLButtonElement | undefined) {
  expect(button).toBeDefined();
  await act(async () => {
    button!.click();
    button!.click();
  });
}

test('Add label sent twice by a double click is sent once', async () => {
  await render();
  await act(async () => buttonNamed('Labels')!.click());
  const box = document.querySelector<HTMLInputElement>('input[aria-label="Label"]')!;
  expect(box).not.toBeNull();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(box, 'urgent');
    box.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await doubleClick(buttonNamed('Add label'));
  expect(calls.fn).toHaveBeenCalledTimes(1);
});

test('Move them sent twice by a double click is sent once', async () => {
  await render();
  await act(async () => buttonNamed('Move')!.click());
  await doubleClick(buttonNamed('Move them'));
  expect(calls.fn).toHaveBeenCalledTimes(1);
});
