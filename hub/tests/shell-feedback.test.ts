// @vitest-environment happy-dom
import { act, createElement, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { WorkspaceContext, type WorkspaceData } from '../src/shell/workspace';

const toasts = vi.hoisted(() => ({ error: [] as string[], plain: [] as string[] }));
vi.mock('sonner', () => ({
  toast: Object.assign((m: string) => void toasts.plain.push(m), { error: (m: string) => void toasts.error.push(m) }),
}));
const mutation = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock('../src/backend/react', () => ({
  useMutation: () => Object.assign(mutation.fn, { withOptimisticUpdate: () => mutation.fn }),
  useQuery: () => undefined,
}));
vi.mock('../src/lib/reportError', () => ({ reportClientError: vi.fn() }));

const { copyText, useCopy } = await import('../src/lib/clipboard');
const { ErrorBoundary } = await import('../src/ErrorBoundary');
const { useMarkRead, useUnsnooze } = await import('../src/inbox/actions');
const { useRowActions } = await import('../src/inbox/model');
const { InboxBar } = await import('../src/inbox/Inbox');
// The bar's code comes once the page has settled, long before anyone has ticked a row.
await (await import('../src/lib/lazyPages')).SelectionBar.warm();
const { InvitePeople } = await import('../src/pages/InvitePeople');
const { INVITE_DEFAULTS } = await import('../src/shell/access');

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  toasts.error.length = 0;
  toasts.plain.length = 0;
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function clipboard(write: (text: string) => Promise<void>) {
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText: write } });
}

test('a refused copy says so instead of failing quietly', async () => {
  clipboard(() => Promise.reject(new DOMException('Document is not focused', 'NotAllowedError')));
  expect(await copyText('ABC-123')).toBe(false);
  expect(toasts.error).toEqual(['Could not copy. Select the text and copy it by hand.']);

  const written: string[] = [];
  clipboard(async (text) => void written.push(text));
  expect(await copyText('ABC-123')).toBe(true);
  expect(written).toEqual(['ABC-123']);
  expect(toasts.error).toHaveLength(1);
});

test('a copy button shows its tick only after the text was copied', async () => {
  let copy!: (text: string) => Promise<boolean>;
  function Button() {
    const state = useCopy();
    copy = state.copy;
    return createElement('span', null, state.copied ? 'Copied' : 'Copy');
  }
  await act(() => root.render(createElement(Button)));

  clipboard(() => Promise.reject(new Error('denied')));
  await act(() => copy('code'));
  expect(host.textContent).toBe('Copy');

  clipboard(() => Promise.resolve());
  await act(() => copy('code'));
  expect(host.textContent).toBe('Copied');
});

test('when copying the invite link is refused, the link is shown to select by hand', async () => {
  const w = { workspace: { _id: 'w1', name: 'Verify' }, projects: [] } as unknown as WorkspaceData;
  mutation.fn = vi.fn().mockResolvedValue({ display: 'ABCD-1234' });
  await act(() =>
    root.render(createElement(WorkspaceContext, { value: w }, createElement(InvitePeople, { onClose: () => {} }))),
  );
  const button = (name: string) =>
    [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === name)!;
  await act(async () => button('Create invite code').click());
  expect(document.querySelector('input[aria-label="Invite link"]')).toBeNull();

  clipboard(() => Promise.reject(new DOMException('Document is not focused', 'NotAllowedError')));
  await act(async () => button('Copy link').click());
  const link = document.querySelector<HTMLInputElement>('input[aria-label="Invite link"]');
  expect(link?.value).toBe(`${window.location.origin}/join/ABCD-1234`);
  expect(link?.readOnly).toBe(true);
  expect(toasts.error).toEqual(['Could not copy. Select the text and copy it by hand.']);
});

test('an invite code is for the whole workspace, once, to comment, until told otherwise', async () => {
  const w = {
    workspace: { _id: 'w1', name: 'Verify' },
    projects: [{ project: { _id: 'p1', name: 'Alpha' } }],
  } as unknown as WorkspaceData;
  mutation.fn = vi.fn().mockResolvedValue({ display: 'ABCD-1234' });
  const onClose = vi.fn();
  await act(() =>
    root.render(createElement(WorkspaceContext, { value: w }, createElement(InvitePeople, { onClose }))),
  );
  const button = (name: string) => [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === name);
  // One project is shared from its own window, so this one names none.
  expect(document.body.textContent).not.toContain('Alpha');
  await act(async () => button('Create invite code')!.click());
  expect(mutation.fn).toHaveBeenLastCalledWith({
    workspaceId: 'w1',
    role: 'member',
    perms: INVITE_DEFAULTS.perms,
    maxUses: 1,
    expiresInDays: 1,
  });
  expect(document.body.textContent).toContain('ABCD-1234');
  await act(async () => button('Make another')!.click());
  expect(document.body.textContent).not.toContain('ABCD-1234');
  await act(async () => button('Cancel')!.click());
  expect(onClose).toHaveBeenCalledOnce();
});

test('the last error screen speaks to a person, reports the error, and offers a way back', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const { reportClientError } = await import('../src/lib/reportError');
  let broken = true;
  function Page() {
    if (broken) throw new TypeError("Cannot read properties of undefined (reading 'workspace')");
    return createElement('p', null, 'Back again');
  }
  await act(() => root.render(createElement(ErrorBoundary, null, createElement(Page))));
  expect(host.querySelector('h1')?.textContent).toBe('KRNL OS stopped working');
  expect(host.textContent).not.toContain('Cannot read properties');
  expect(reportClientError).toHaveBeenCalledOnce();

  broken = false;
  const tryAgain = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Try again')!;
  await act(() => tryAgain.click());
  expect(host.textContent).toBe('Back again');
});

test('something thrown as null still shows the error screen', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  function Page(): never {
    throw null;
  }
  await act(() => root.render(createElement(ErrorBoundary, null, createElement(Page))));
  expect(host.querySelector('h1')?.textContent).toBe('KRNL OS stopped working');
});

test('an inbox action resolves to whether it worked, so a failed one keeps the selection', async () => {
  const w = { workspace: { _id: 'w1' } } as unknown as WorkspaceData;
  const results: boolean[] = [];
  function Bar({ act: run }: { act: 'read' | 'wake' }) {
    const markRead = useMarkRead();
    const unsnooze = useUnsnooze();
    useEffect(() => {
      void (run === 'read' ? markRead : unsnooze)(['n1' as never]).then((ok) => results.push(ok));
    }, []); // eslint-disable-line react-hooks/exhaustive-deps
    return null;
  }
  const render = (run: 'read' | 'wake') =>
    act(() =>
      root.render(
        createElement(WorkspaceContext, { value: w }, createElement(Bar, { act: run, key: results.length + run })),
      ),
    );

  mutation.fn = vi.fn().mockRejectedValue(new Error('offline'));
  await render('read');
  await vi.waitFor(() => expect(results).toEqual([false]));
  expect(toasts.error).toEqual(['Something went wrong. Try again.']);

  mutation.fn = vi.fn().mockResolvedValue(null);
  await render('wake');
  await vi.waitFor(() => expect(results).toEqual([false, true]));
});

/** The selection bar over one ticked group, with an inbox that fails until `online` is set. */
function inboxBar(onClear = vi.fn()) {
  const w = { workspace: { _id: 'w1' } } as unknown as WorkspaceData;
  const state = { sent: [] as string[][], online: false, onClear };
  mutation.fn = vi.fn(async ({ ids }: { ids: string[] }) => {
    state.sent.push(ids);
    if (!state.online) throw new Error('offline');
    return 1;
  });
  function Bar({ ids }: { ids: string[] }) {
    const act = useRowActions('open');
    return createElement(InboxBar, {
      mode: 'open',
      picked: [{ key: 'group:issue:LAU-1', ids: ids as never, unread: false, act }],
      shown: 1,
      onSelectAll: () => {},
      onClear,
    });
  }
  // The live inbox decides what the group holds on each render.
  const render = (ids: string[]) =>
    act(() =>
      root.render(
        createElement(
          WorkspaceContext,
          { value: w },
          createElement(MemoryRouter, null, createElement(Bar, { ids })),
        ),
      ),
    );
  const markDone = async () => {
    const before = state.sent.length;
    await act(async () =>
      [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Mark done'))!.click(),
    );
    await vi.waitFor(() => expect(state.sent).toHaveLength(before + 1));
    return state.sent.at(-1);
  };
  return { state, render, markDone };
}

test('trying a failed inbox action again acts on the items chosen, not on ones that arrived since', async () => {
  const { state, render, markDone } = inboxBar();
  await render(['n1', 'n2']);
  expect(await markDone()).toEqual(['n1', 'n2']);
  expect(state.onClear).not.toHaveBeenCalled();

  // A third item from the same source arrives, and the action is tried again.
  await render(['n1', 'n2', 'n3']);
  state.online = true;
  expect(await markDone()).toEqual(['n1', 'n2']);
  expect(state.onClear).toHaveBeenCalledOnce();
});

test('a retry leaves out a chosen item that is no longer listed', async () => {
  const { state, render, markDone } = inboxBar();
  await render(['n1', 'n2']);
  await markDone();
  // n1 was moved on another device, and n3 arrived.
  await render(['n2', 'n3']);
  state.online = true;
  expect(await markDone()).toEqual(['n2']);
});
