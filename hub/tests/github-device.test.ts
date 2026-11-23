/** @vitest-environment happy-dom */
import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import type { Id } from '../convex/_generated/dataModel';
import { githubDevice, nativeGitHubToken } from '../src/github/nativeGitHub';
import { GitHubDialog } from '../src/github/GitHubDialog';

const projectId = 'project-local' as Id<'projects'>;

afterEach(() => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(window, '__KRNL_LOCAL__');
});

test('only a native window supplies the launch token', () => {
  expect(nativeGitHubToken()).toBeUndefined();
  Object.defineProperty(window, '__KRNL_LOCAL__', { value: { token: 'local-launch' }, configurable: true });
  expect(nativeGitHubToken()).toBe('local-launch');
});

test('device requests stay on the local origin and send only the project and operation', async () => {
  const reply = {
    state: 'waiting',
    flowId: 'flow',
    userCode: 'AB12-CD34',
    verificationUri: 'https://github.com/login/device',
  };
  const fetcher = vi.fn().mockResolvedValue(Response.json(reply));
  vi.stubGlobal('fetch', fetcher);
  const caller = new AbortController();
  await expect(githubDevice('local-launch', projectId, { operation: 'start' }, caller.signal)).resolves.toEqual(reply);
  expect(fetcher).toHaveBeenCalledExactlyOnceWith('/api/native/github', {
    method: 'POST',
    headers: { 'Authorization': 'Bearer local-launch', 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectId, command: { operation: 'start' } }),
    cache: 'no-store',
    credentials: 'omit',
    mode: 'same-origin',
    redirect: 'error',
    signal: expect.any(AbortSignal),
  });
  const sent: AbortSignal = fetcher.mock.calls[0][1].signal;
  expect(sent.aborted).toBe(false);
  caller.abort();
  expect(sent.aborted).toBe(true);
});

test('a build without native GitHub is distinct from a refused request', async () => {
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ error: 'not_found' }, { status: 404 }))
    .mockResolvedValueOnce(
      Response.json({ error: { code: 'github_keychain_locked', message: 'Unlock the keychain.' } }, { status: 400 }),
    );
  vi.stubGlobal('fetch', fetcher);
  await expect(githubDevice('launch', projectId, { operation: 'status' })).resolves.toEqual({ state: 'disabled' });
  await expect(githubDevice('launch', projectId, { operation: 'confirm', id: 'flow' })).rejects.toThrow(
    'Unlock the keychain.',
  );
});

const backend = vi.hoisted(() => ({
  available: vi.fn(),
  link: vi.fn(),
  mutate: vi.fn(),
  project: { configured: false, canManage: true, connectionInterrupted: false, repos: [], installations: [] },
}));

vi.mock('../src/backend/react', async () => {
  const { getFunctionName } = await import('convex/server');
  return {
    useQuery: () => backend.project,
    useAction: (ref: Parameters<typeof getFunctionName>[0]) =>
      getFunctionName(ref) === 'github:availableRepos' ? backend.available : backend.link,
    useMutation: () => backend.mutate,
  };
});

vi.mock('../src/components/ui/dialog', () => ({
  Dialog: ({ open, children }: { open: boolean; children: ReactNode }) => (open ? children : null),
  DialogContent: ({ children }: { children: ReactNode }) => createElement('section', null, children),
  DialogHeader: ({ children }: { children: ReactNode }) => createElement('header', null, children),
  DialogTitle: ({ children }: { children: ReactNode }) => createElement('h2', null, children),
  DialogDescription: ({ children }: { children: ReactNode }) => createElement('p', null, children),
}));

async function withDialog(run: (host: HTMLDivElement) => Promise<void>) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(createElement(GitHubDialog, { open: true, onOpenChange: vi.fn(), projectId, projectName: 'Atlas' }));
    });
    await run(host);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
}

const button = (host: HTMLDivElement, text: string) =>
  [...host.querySelectorAll('button')].find((node) => node.textContent?.trim() === text);

test('the hosted dialog keeps its existing connect action', async () => {
  const fetcher = vi.fn();
  vi.stubGlobal('fetch', fetcher);
  backend.project.configured = true;
  try {
    await withDialog(async (host) => {
      expect(button(host, 'Connect GitHub')).toBeDefined();
      expect(button(host, 'Sign in to GitHub')).toBeUndefined();
      expect(fetcher).not.toHaveBeenCalled();
    });
  } finally {
    backend.project.configured = false;
  }
});

test('the desktop shows the code, verifies the account and connects a listed repository', async () => {
  vi.useFakeTimers();
  Object.defineProperty(window, '__KRNL_LOCAL__', { value: { token: 'local-launch' }, configurable: true });
  const waiting = {
    state: 'waiting',
    flowId: 'flow',
    userCode: 'AB12-CD34',
    verificationUri: 'https://github.com/login/device',
  };
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ state: 'disconnected' }))
    .mockResolvedValueOnce(Response.json(waiting))
    .mockResolvedValueOnce(Response.json(waiting))
    .mockResolvedValueOnce(Response.json({ state: 'confirm', flowId: 'flow', login: 'octocat' }))
    .mockResolvedValueOnce(Response.json({ state: 'connected', login: 'octocat' }));
  vi.stubGlobal('fetch', fetcher);
  backend.available.mockResolvedValue([
    { installationId: 77, repoId: 501, fullName: 'krnl/atlas', private: true, linked: false },
  ]);
  backend.link.mockResolvedValue('repo-local');
  try {
    await withDialog(async (host) => {
      await act(async () => vi.advanceTimersByTimeAsync(1));
      await act(async () => button(host, 'Sign in to GitHub')?.click());
      expect(host.textContent).toContain('AB12-CD34');
      expect(host.textContent).toContain('https://github.com/login/device');
      await act(async () => button(host, 'Open GitHub')?.click());
      await act(async () => vi.advanceTimersByTimeAsync(1000));
      expect(host.textContent).toContain('GitHub approved @octocat');
      expect(host.textContent).not.toContain('AB12-CD34');
      await act(async () => button(host, 'Use this account')?.click());
      expect(host.textContent).toContain('Signed in as @octocat');
      expect(host.textContent).toContain('krnl/atlas');
      await act(async () => button(host, 'Connect')?.click());
      expect(backend.link).toHaveBeenCalledExactlyOnceWith({ projectId, installationId: 77, repoId: 501 });
      expect(
        fetcher.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string).command.operation),
      ).toEqual(['status', 'start', 'open', 'poll', 'confirm']);
    });
  } finally {
    vi.useRealTimers();
    backend.available.mockReset();
    backend.link.mockReset();
  }
});


test('an unanswered local sign-in call is bounded even without a caller signal', async () => {
  const waited = new AbortController();
  const deadline = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(waited.signal);
  const fetcher = vi.fn((_path: string, init: RequestInit) =>
    new Promise<Response>((_, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason))));
  vi.stubGlobal('fetch', fetcher);
  try {
    const answer = githubDevice('launch', projectId, { operation: 'start' });
    waited.abort(new DOMException('Sign-in timed out', 'TimeoutError'));
    await expect(answer).rejects.toThrow('Sign-in timed out');
    expect(deadline).toHaveBeenCalledExactlyOnceWith(25_000);
    expect(fetcher).toHaveBeenCalledTimes(1);
  } finally {
    deadline.mockRestore();
  }
});

test.each(['hosted', 'desktop'])('%s Settings shows a recorded interruption and offers reconnect', async (backendKind) => {
  backend.project.configured = true;
  backend.project.connectionInterrupted = backendKind === 'hosted';
  if (backendKind === 'desktop') {
    Object.defineProperty(window, '__KRNL_LOCAL__', { value: { token: 'local-launch' }, configurable: true });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ state: 'reconnect', interrupted: true })));
  }
  try {
    await withDialog(async (host) => {
      await vi.waitFor(() => expect(host.textContent).toContain('The GitHub connection was interrupted.'));
      expect(button(host, 'Reconnect GitHub')).toBeDefined();
    });
  } finally {
    backend.project.configured = false;
    backend.project.connectionInterrupted = false;
  }
});
