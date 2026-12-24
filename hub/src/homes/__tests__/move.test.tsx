// @vitest-environment happy-dom
// Moving a home (krnl-desktop remote_homes/moving.rs): the dialog starts a move through the native commands, shows
// each step and the bytes sent, offers Cancel only before the point of no return, says plainly how it ended, and
// is not drawn at all outside the desktop app's window.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { MoveProgress } from '@/homes/move';
import type { WorkspaceHome } from '@/homes/types';

const auth = { getAccessToken: () => Promise.resolve('access-token') };
vi.mock('@/auth', () => ({ useAuth: () => auth }));
vi.mock('@/homes/active', () => ({
  activeHomeClient: () => null,
  fetchOn: () => Promise.resolve(new Response('{}', { status: 404 })),
}));

const { MoveDialog, SettingsMoveWorkspace } = await import('@/pages/SettingsMoveWorkspace');
const { homeAt, stepState, whyNotMove } = await import('@/homes/move');

const vps: WorkspaceHome = {
  id: 'vps1',
  name: 'Studio VPS',
  hostType: 'vps',
  endpointUrl: 'https://vps.example',
  authMode: 'token',
  authRef: 'ref_0123456789',
  addedAt: 1,
};

const calls: { command: string; args?: Record<string, unknown> }[] = [];
let status: MoveProgress | null = null;
let cancellable = true;

const progress = (over: Partial<MoveProgress>): MoveProgress => ({
  standing: 'running',
  step: 'check',
  sent: 0,
  total: 0,
  cancellable: true,
  message: 'Checking this Mac and Studio VPS.',
  error: null,
  source: 'this Mac',
  target: 'Studio VPS',
  targetUrl: 'https://vps.example',
  ...over,
});

function desktop() {
  Object.assign(window, {
    __KRNL_LOCAL__: { token: 't', windowLabel: 'main-0' },
    __TAURI_INTERNALS__: {
      invoke: (command: string, args?: Record<string, unknown>) => {
        calls.push({ command, args });
        if (command === 'remote_home_move') {
          status = progress({});
          return Promise.resolve(status);
        }
        if (command === 'remote_home_move_status') return Promise.resolve(status);
        if (command === 'remote_home_move_cancel') return Promise.resolve(cancellable);
        return Promise.reject(new Error(`unexpected ${command}`));
      },
    },
  });
}

let root: Root;
let host: HTMLElement;
const settle = () => act(async () => await new Promise((r) => setTimeout(r, 0)));
const button = (text: string | RegExp) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
    typeof text === 'string' ? b.textContent?.trim() === text : text.test(b.textContent ?? ''),
  );
/** Wait until the dialog, which asks the app how the move stands every so often, shows `seen`. */
async function until(seen: () => boolean) {
  for (let i = 0; i < 200 && !seen(); i++) await act(async () => await new Promise((r) => setTimeout(r, 25)));
  expect(seen(), 'the dialog caught up').toBe(true);
}
async function click(el: HTMLElement | undefined) {
  expect(el, 'element to click').toBeTruthy();
  await act(async () => el!.click());
  await settle();
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  calls.length = 0;
  status = null;
  cancellable = true;
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = '';
  delete (window as { __KRNL_LOCAL__?: unknown }).__KRNL_LOCAL__;
  delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
});

describe('moving a home', () => {
  test('the steps a person sees follow where the move stands', () => {
    expect(stepState('check', 'transfer')).toBe('done');
    expect(stepState('transfer', 'transfer')).toBe('now');
    expect(stepState('verify', 'transfer')).toBe('later');
    // Readying the target is shown as part of pausing changes.
    expect(stepState('fenceSource', 'fenceTarget')).toBe('now');
    expect(homeAt([vps], 'https://vps.example/')).toBe(vps);
    expect(homeAt([vps], 'https://other.example')).toBeUndefined();
    expect(homeAt([vps], 'not a url')).toBeUndefined();
  });

  test('a home that cannot move now says why', () => {
    const local = { ...vps, id: 'local', hostType: 'local', authMode: 'local', authRef: undefined } as unknown as WorkspaceHome;
    const cloud = { ...vps, id: 'cloud1', hostType: 'cloud', authMode: 'cloud' } as WorkspaceHome;
    expect(whyNotMove(cloud, [local, vps, cloud])).toBe('A KRNL Cloud workspace cannot move yet.');
    // KRNL Cloud cannot take one either, so it is no place to go.
    expect(whyNotMove(local, [local, cloud])).toBe('Add your server first. In the workspace menu, choose Add…, then Add a remote home.');
    expect(whyNotMove(local, [local, vps])).toBeUndefined();
    expect(whyNotMove(vps, [local, vps])).toBeUndefined();
  });

  test('nothing is drawn outside the desktop app', async () => {
    await act(async () =>
      root.render(
        <MemoryRouter>
          <SettingsMoveWorkspace />
        </MemoryRouter>,
      ),
    );
    await settle();
    expect(host.innerHTML).toBe('');
  });

  test('where a home cannot move, Settings keeps the button greyed out and says why', async () => {
    desktop();
    const { HomesContext } = await import('@/homes/context');
    const local = { ...vps, id: 'local', name: 'Local', hostType: 'local', authMode: 'local', endpointUrl: '', authRef: undefined } as unknown as WorkspaceHome;
    const cloud = { ...vps, id: 'cloud1', name: 'Acme', hostType: 'cloud', authMode: 'cloud' } as WorkspaceHome;
    const settings = async (home: WorkspaceHome, homes: WorkspaceHome[]) => {
      const registry = { list: () => homes, subscribe: () => () => {}, active: () => home };
      await act(async () => root.render(<HomesContext.Provider key={home.id + homes.length} value={{ registry, home, env: {}, client: null } as never}><SettingsMoveWorkspace /></HomesContext.Provider>));
      await settle();
    };
    for (const [home, homes, name, why] of [
      [cloud, [local, cloud], /^Bring it back to this/, 'A KRNL Cloud workspace cannot move yet.'],
      [local, [local, cloud], 'Move this workspace to…', 'Add your server first. In the workspace menu, choose Add…, then Add a remote home.'],
    ] as const) {
      await settings(home, [...homes]);
      expect(host.textContent).toContain(why);
      expect(button(name)!.getAttribute('aria-disabled')).toBe('true');
      expect(button(name)!.getAttribute('aria-description')).toBe(why);
      await click(button(name));
      expect(document.querySelector('[role="dialog"]')).toBeNull();
    }
    // A move that runs is said to every window. A home that has no part in it shows none of it.
    status = progress({ step: 'transfer' });
    await settings(cloud, [local, vps, cloud]);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    status = null;
    // Its core did not answer the question, as it does not for someone who does not run it: nothing is said of a move.
    await settings(vps, [local, vps]);
    expect(host.innerHTML).toBe('');
  });

  test('a move starts with the home named by its sign-in, never a token, and shows its progress', async () => {
    desktop();
    const closed = vi.fn();
    await act(async () =>
      root.render(<MoveDialog direction="away" servers={[vps]} onClose={closed} onOpen={() => {}} />),
    );
    await settle();
    expect(document.body.textContent).toContain('nothing is lost');
    await click(button('Move'));
    const started = calls.find((c) => c.command === 'remote_home_move');
    expect(started?.args).toEqual({
      direction: 'away',
      authRef: vps.authRef,
      endpoint: vps.endpointUrl,
      name: 'Studio VPS',
    });

    status = progress({
      step: 'transfer',
      sent: 5 * 1024 * 1024,
      total: 10 * 1024 * 1024,
      message: 'Sending a copy to Studio VPS.',
    });
    await until(() => document.body.textContent?.includes('5.0 MB of 10.0 MB') ?? false);
    expect(document.querySelector('[data-state="now"]')?.textContent).toContain('Send a copy');

    await click(button('Cancel'));
    expect(calls.some((c) => c.command === 'remote_home_move_cancel')).toBe(true);
  });

  test('after the point of no return Cancel is gone', async () => {
    desktop();
    status = progress({ step: 'mark', cancellable: false });
    await act(async () =>
      root.render(<MoveDialog direction="away" servers={[vps]} onClose={() => {}} onOpen={() => {}} />),
    );
    await settle();
    expect(button('Cancel')).toBeUndefined();
    expect(button('Too late to cancel')?.disabled).toBe(true);
  });

  test('a move that stopped says nothing was lost, and a finished one opens the workspace there', async () => {
    desktop();
    status = progress({ standing: 'failed', step: 'transfer', error: 'Studio VPS stopped taking the copy.' });
    await act(async () =>
      root.render(<MoveDialog direction="away" servers={[vps]} onClose={() => {}} onOpen={() => {}} />),
    );
    // The dialog shows a move only while it runs; a new one starts from the start.
    await settle();
    expect(document.body.textContent).toContain('Move to Studio VPS');
    act(() => root.unmount());

    root = createRoot(host);
    status = progress({ standing: 'running', step: 'verify' });
    const opened = vi.fn();
    await act(async () =>
      root.render(<MoveDialog direction="away" servers={[vps]} onClose={() => {}} onOpen={opened} />),
    );
    await settle();
    status = progress({ standing: 'failed', step: 'verify', error: 'The two copies differ.', sourceResumed: true });
    await until(
      () =>
        document.body.textContent?.includes('The two copies differ. Nothing was lost: this Mac takes changes again.') ??
        false,
    );

    act(() => root.unmount());
    root = createRoot(host);
    status = progress({ standing: 'running', step: 'open', cancellable: false });
    await act(async () =>
      root.render(<MoveDialog direction="away" servers={[vps]} onClose={() => {}} onOpen={opened} />),
    );
    await settle();
    status = progress({
      standing: 'done',
      step: 'done',
      cancellable: false,
      message: 'The workspace now lives in Studio VPS.',
    });
    await until(() => button('Open it there') !== undefined);
    await click(button('Open it there'));
    expect(opened).toHaveBeenCalledWith(vps);
  });

  test('an app that stops answering is asked less often, and after about a minute the dialog says so', async () => {
    desktop();
    status = progress({
      standing: 'running',
      step: 'transfer',
      total: 10,
      sent: 5,
      message: 'Sending a copy to Studio VPS.',
    });
    const closed = vi.fn();
    vi.useFakeTimers();
    try {
      await act(async () =>
        root.render(<MoveDialog direction="away" servers={[vps]} onClose={closed} onOpen={() => {}} />),
      );
      await act(async () => vi.advanceTimersByTimeAsync(0));
      // No move at all while one was running: the dialog keeps the last progress, never its first screen.
      status = null;
      const asks = () => calls.filter((c) => c.command === 'remote_home_move_status').length;
      const before = asks();
      for (let ms = 0; ms < 20_000; ms += 100) await act(async () => vi.advanceTimersByTimeAsync(100));
      expect(document.body.textContent).toContain('Sending a copy to Studio VPS.');
      expect(button('Move')).toBeUndefined();
      // Backing off: 20 s at 400 ms would be 50 asks.
      expect(asks() - before).toBeLessThan(10);
      expect(document.querySelector('[role="alert"]')).toBeNull();

      for (let ms = 0; ms < 60_000; ms += 500) await act(async () => vi.advanceTimersByTimeAsync(500));
      expect(document.body.textContent).toContain('may still be running');
      await act(async () => button('Close')!.click());
      expect(closed).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  test('a move that could not put things back never says this Mac takes changes again', async () => {
    desktop();
    status = progress({ standing: 'running', step: 'install' });
    await act(async () =>
      root.render(<MoveDialog direction="away" servers={[vps]} onClose={() => {}} onOpen={() => {}} />),
    );
    await settle();
    status = progress({
      standing: 'cancelled',
      step: 'install',
      error: 'The move was cancelled. Then putting things back failed too: Studio VPS could not be checked.',
      message: 'Nothing moved, but this Mac is still paused until Studio VPS is checked.',
      sourceResumed: false,
    });
    await until(() => document.body.textContent?.includes('could not be checked') ?? false);
    expect(document.body.textContent).toContain('this Mac is still paused');
    expect(document.body.textContent).not.toContain('takes changes again');
  });

  test('a move that did not end offers Resume, and Resume anyway only once the other home cannot be checked', async () => {
    const { InterruptedNotice } = await import('@/pages/SettingsMoveWorkspace');
    const resumes: unknown[] = [];
    let refuse = true;
    Object.assign(window, {
      __KRNL_LOCAL__: { token: 't', windowLabel: 'main-0' },
      __TAURI_INTERNALS__: {
        invoke: (command: string, args?: Record<string, unknown>) => {
          if (command !== 'remote_home_move_resume') return Promise.reject(new Error(`unexpected ${command}`));
          resumes.push(args);
          return refuse ? Promise.reject(new Error('Studio VPS could not be checked.')) : Promise.resolve('putBack');
        },
      },
    });
    const sorted = vi.fn();
    const move = { direction: 'away' as const, source: 'this Mac', target: 'Studio VPS', endpoint: vps.endpointUrl };
    await act(async () => root.render(<InterruptedNotice move={move} onSorted={sorted} />));
    expect(document.body.textContent).toContain('changes are paused');
    expect(button(/anyway/)).toBeUndefined();
    await click(button('Resume'));
    expect(resumes).toEqual([{ anyway: false }]);
    expect(document.body.textContent).toContain('Studio VPS could not be checked.');
    expect(sorted).not.toHaveBeenCalled();
    refuse = false;
    await click(button('Resume this Mac anyway'));
    expect(resumes).toEqual([{ anyway: false }, { anyway: true }]);
    expect(document.body.textContent).toContain('this Mac takes changes again');
    expect(sorted).toHaveBeenCalled();
  });
});
