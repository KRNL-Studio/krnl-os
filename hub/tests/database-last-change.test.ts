// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, test, vi } from 'vitest';
import { useLastDatabaseChange } from '../src/databases/lastChange';

test('a rename that finishes after leaving a row page is available from the database toolbar', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  let finishRename: (batch: string) => void;
  let finishUndo: (batch: string) => void;
  function View({ database, member }: { database: string; member: string }) {
    const { batch, remember, forget } = useLastDatabaseChange(database, member);
    return createElement('button', {
      disabled: !batch,
      onClick: () => { finishRename = remember; finishUndo = forget; },
    }, batch);
  }
  function Edit() {
    const { remember } = useLastDatabaseChange('database', 'member');
    return createElement('button', { onClick: () => { finishRename = remember; } }, 'Rename');
  }
  const button = () => host.querySelector('button')!;
  try {
    await act(() => root.render(createElement(Edit)));
    await act(() => button().click());
    await act(() => root.render(createElement(View, { database: 'database', member: 'member' })));
    expect(button().disabled).toBe(true);
    await act(() => finishRename('rename'));
    expect(button().textContent).toBe('rename');
    expect(button().disabled).toBe(false);
    await act(() => button().click());
    await act(() => {
      finishRename('later');
      finishUndo('rename');
    });
    expect(button().textContent).toBe('later');
    await act(() => root.render(createElement(View, { database: 'database', member: 'another member' })));
    expect(button().disabled).toBe(true);
    await act(() => root.render(createElement(View, { database: 'another database', member: 'member' })));
    expect(button().disabled).toBe(true);
    await act(() => finishUndo('later'));
    await act(() => root.render(createElement(View, { database: 'database', member: 'member' })));
    expect(button().disabled).toBe(true);
  } finally {
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
