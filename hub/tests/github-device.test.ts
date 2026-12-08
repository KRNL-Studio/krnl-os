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
  const signal = new AbortController().signal;
  await expect(githubDevice('local-launch', projectId, { operation: 'start' }, signal)).resolves.toEqual(reply);
  expect(fetcher).toHaveBeenCalledExactlyOnceWith('/api/native/github', {
    method: 'POST',
    headers: { 'Authorization': 'Bearer local-launch', 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectId, command: { operation: 'start' } }),
    cache: 'no-store',
    credentials: 'omit',
    mode: 'same-origin',
    redirect: 'error',
    signal,
  });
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
  project: { configured: false, canManage: true, repos: [], installations: [] },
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

const PAT = 'github_pat_11AAAAAAA0exampleOnlyNotReal_0123456789';

function type(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

/** Waits until the dialog shows `text`, instead of sleeping. */
const shows = (host: HTMLDivElement, text: string) =>
  vi.waitFor(async () => {
    await act(async () => {});
    expect(host.textContent).toContain(text);
  });

test('a build without the App says why and connects with a personal access token', async () => {
  Object.defineProperty(window, '__KRNL_LOCAL__', { value: { token: 'local-launch' }, configurable: true });
  const why = "One-click GitHub sign-in is not in this build: it was built without the KRNL OS GitHub App's Client ID";
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ state: 'disconnected', appSignIn: false, appSignInUnavailable: why }))
    .mockResolvedValueOnce(Response.json({ state: 'connected', login: 'solo', via: 'token', appSignIn: false }));
  vi.stubGlobal('fetch', fetcher);
  backend.available.mockResolvedValue([
    { installationId: -47, repoId: 601, fullName: 'solo/notes', private: true, linked: false },
  ]);
  try {
    await withDialog(async (host) => {
      await shows(host, why);
      expect(host.textContent).not.toContain('GitHub is not set up here yet');
      expect(button(host, 'Sign in to GitHub')).toBeUndefined();
      const link = [...host.querySelectorAll('a')].find((a) => a.textContent?.includes('Create a fine-grained token'));
      expect(link?.getAttribute('href')).toMatch(
        /^https:\/\/github\.com\/settings\/personal-access-tokens\/new\?.*issues=read&pull_requests=read/,
      );
      const input = host.querySelector<HTMLInputElement>('input[type="password"]');
      if (!input) throw new Error('no token field');
      await act(async () => type(input, PAT));
      await act(async () => button(host, 'Save token')?.click());
      await shows(host, 'Signed in as @solo');
      const sent = (fetcher.mock.calls[1] as [string, RequestInit])[1].body as string;
      expect(JSON.parse(sent)).toEqual({ projectId, command: { operation: 'useToken', token: PAT } });
      expect(host.textContent).toContain('Signed in as @solo on this device with a personal access token.');
      expect(button(host, 'Install or manage the app on GitHub')).toBeUndefined();
      expect(host.textContent).toContain('solo/notes');
      expect(host.innerHTML).not.toContain(PAT);
      expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toContain(PAT);
    });
  } finally {
    backend.available.mockReset();
  }
});

test('a refused token asks for a new one and the field never keeps it', async () => {
  Object.defineProperty(window, '__KRNL_LOCAL__', { value: { token: 'local-launch' }, configurable: true });
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ state: 'reconnect', login: 'solo', via: 'token', appSignIn: true }))
    .mockResolvedValueOnce(
      Response.json(
        { error: { code: 'github_token_refused', message: 'GitHub did not accept that token.' } },
        { status: 400 },
      ),
    );
  vi.stubGlobal('fetch', fetcher);
  await withDialog(async (host) => {
    await shows(host, 'GitHub no longer accepts the saved token');
    expect(button(host, 'Sign in to GitHub')).toBeDefined();
    const input = host.querySelector<HTMLInputElement>('input[type="password"]');
    if (!input) throw new Error('no token field');
    await act(async () => type(input, PAT));
    await act(async () => button(host, 'Save token')?.click());
    await shows(host, 'GitHub did not accept that token.');
    expect(input.value).toBe('');
  });
});

const quietRepo = { _id: 'repo-1', fullName: 'solo/notes', defaultBranch: 'main', private: false, automation: false };

/** A desktop core that answers each native GitHub operation from `answers`. One without an answer is refused, as
 *  a core built before that operation refuses it. */
function nativeCore(answers: Record<string, () => unknown>) {
  const fetcher = vi.fn((_url: string, init: RequestInit) => {
    const operation = (JSON.parse(init.body as string) as { command: { operation: string } }).command.operation;
    const answer = answers[operation];
    return Promise.resolve(
      answer
        ? Response.json(answer())
        : Response.json({ error: { code: 'bad_request', message: 'Invalid GitHub request.' } }, { status: 400 }),
    );
  });
  vi.stubGlobal('fetch', fetcher);
  return fetcher;
}

test("a sign-in with KRNL OS's OAuth App offers nothing to install", async () => {
  Object.defineProperty(window, '__KRNL_LOCAL__', { value: { token: 'local-launch' }, configurable: true });
  nativeCore({ status: () => ({ state: 'connected', login: 'solo', via: 'app', appSignIn: true, appInstall: false }) });
  backend.available.mockResolvedValue([]);
  try {
    await withDialog(async (host) => {
      await shows(host, 'Signed in as @solo on this device.');
      expect(button(host, 'Install or manage the app on GitHub')).toBeUndefined();
    });
  } finally {
    backend.available.mockReset();
  }
});

test('a sign-in with a GitHub App still offers to install it', async () => {
  Object.defineProperty(window, '__KRNL_LOCAL__', { value: { token: 'local-launch' }, configurable: true });
  nativeCore({ status: () => ({ state: 'connected', login: 'solo', via: 'app', appSignIn: true, appInstall: true }) });
  backend.available.mockResolvedValue([]);
  try {
    await withDialog(async (host) => {
      await shows(host, 'Signed in as @solo on this device.');
      expect(button(host, 'Install or manage the app on GitHub')).toBeDefined();
    });
  } finally {
    backend.available.mockReset();
  }
});

const operations = (fetcher: ReturnType<typeof nativeCore>) =>
  fetcher.mock.calls.map(
    ([, init]) => (JSON.parse(init.body as string) as { command: { operation: string } }).command.operation,
  );

test('a desktop core without the poller explains why merges do not move issues', async () => {
  Object.defineProperty(window, '__KRNL_LOCAL__', { value: { token: 'local-launch' }, configurable: true });
  nativeCore({ status: () => ({ state: 'connected', login: 'solo', via: 'app' }) });
  backend.available.mockResolvedValue([]);
  Object.assign(backend.project, { repos: [quietRepo] });
  try {
    await withDialog(async (host) => {
      await shows(host, 'Moving issues on merge needs live updates from GitHub');
      expect(host.querySelector('[role="switch"]')).toBeNull();
    });
  } finally {
    Object.assign(backend.project, { repos: [] });
    backend.available.mockReset();
  }
});

test('a passing failure to read the poller is not taken for a core without one', async () => {
  Object.defineProperty(window, '__KRNL_LOCAL__', { value: { token: 'local-launch' }, configurable: true });
  const fetcher = nativeCore({ status: () => ({ state: 'connected', login: 'solo', via: 'token' }) });
  const base = fetcher.getMockImplementation();
  fetcher.mockImplementation((url: string, init: RequestInit) => {
    const operation = (JSON.parse(init.body as string) as { command: { operation: string } }).command.operation;
    if (operation === 'pollStatus')
      return Promise.resolve(Response.json({ error: { code: 'internal', message: 'Busy.' } }, { status: 500 }));
    return base!(url, init);
  });
  backend.available.mockResolvedValue([]);
  Object.assign(backend.project, { repos: [quietRepo] });
  try {
    await withDialog(async (host) => {
      await vi.waitFor(() => expect(operations(fetcher)).toContain('pollStatus'));
      await act(async () => {});
      expect(host.textContent).not.toContain('Moving issues on merge needs live updates');
    });
  } finally {
    Object.assign(backend.project, { repos: [] });
    backend.available.mockReset();
  }
});

test('the desktop polls GitHub: a repository says when it was checked and has the moving issues switch', async () => {
  Object.defineProperty(window, '__KRNL_LOCAL__', { value: { token: 'local-launch' }, configurable: true });
  const checked = { pause: null, repos: [{ id: 'repo-1', checkedAt: Date.now() - 120_000, error: null }] };
  const fetcher = nativeCore({
    status: () => ({ state: 'connected', login: 'solo', via: 'token' }),
    pollStatus: () => checked,
    pollNow: () => checked,
  });
  backend.available.mockResolvedValue([]);
  Object.assign(backend.project, { repos: [quietRepo] });
  try {
    await withDialog(async (host) => {
      await shows(host, 'Checked GitHub 2 minutes ago.');
      expect(host.textContent).not.toContain('needs live updates');
      const toggle = host.querySelector<HTMLElement>('[role="switch"]');
      expect(toggle).not.toBeNull();
      await act(async () => toggle?.click());
      expect(backend.mutate).toHaveBeenCalledWith({ id: 'repo-1', automation: true });
      await act(async () => button(host, 'Check GitHub now')?.click());
      expect(operations(fetcher)).toContain('pollNow');
    });
  } finally {
    Object.assign(backend.project, { repos: [] });
    backend.available.mockReset();
    backend.mutate.mockReset();
  }
});

test('the desktop says what went wrong reading GitHub and why it is waiting', async () => {
  Object.defineProperty(window, '__KRNL_LOCAL__', { value: { token: 'local-launch' }, configurable: true });
  nativeCore({
    status: () => ({ state: 'connected', login: 'solo', via: 'token' }),
    pollStatus: () => ({
      pause: { reason: 'rate_limited', until: new Date(2026, 11, 5, 14, 30).getTime() },
      repos: [
        {
          id: 'repo-1',
          checkedAt: Date.now(),
          error: 'GitHub is limiting requests. KRNL OS waits and checks again later.',
        },
      ],
    }),
  });
  backend.available.mockResolvedValue([]);
  Object.assign(backend.project, { repos: [quietRepo] });
  try {
    await withDialog(async (host) => {
      await shows(host, 'GitHub asked KRNL OS to slow down. It checks again at 14:30.');
      const alert = [...host.querySelectorAll('[role="alert"]')].map((n) => n.textContent);
      expect(alert).toContain('GitHub is limiting requests. KRNL OS waits and checks again later.');
    });
  } finally {
    Object.assign(backend.project, { repos: [] });
    backend.available.mockReset();
  }
});

test('the desktop banner says why merges do not move issues and offers no settings without a switch', async () => {
  const { MergeBanner } = await import('../src/github/MergeBanner');
  Object.assign(backend.project, { repos: [quietRepo], installed: true, noRepository: false, strays: [] });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  // A desktop core built before the poller refuses to say when it last read GitHub.
  nativeCore({});
  const render = async (wait?: string) => {
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    await act(async () => root.render(createElement(MergeBanner, { projectId, projectName: 'Atlas' })));
    if (wait)
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(host.textContent).toContain(wait);
      });
    const text = host.textContent ?? '';
    const settings = button(host, 'GitHub settings');
    await act(async () => root.unmount());
    host.remove();
    return { text, settings };
  };
  try {
    const hosted = await render();
    expect(hosted.text).toContain('moving issues is off for every repository');
    expect(hosted.settings).toBeDefined();
    Object.defineProperty(window, '__KRNL_LOCAL__', { value: { token: 'local-launch' }, configurable: true });
    const desktop = await render('pull request updates');
    expect(desktop.text).toContain('the desktop app does not get pull request updates from GitHub');
    expect(desktop.settings).toBeUndefined();

    // The notice has nothing to act on, so the person can put it away for this project, and it stays away.
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    await act(async () => root.render(createElement(MergeBanner, { projectId, projectName: 'Atlas' })));
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(button(host, 'Dismiss')).toBeDefined();
    });
    await act(async () => button(host, 'Dismiss')?.click());
    expect(host.textContent).not.toContain('pull request updates');
    await act(async () => root.unmount());
    host.remove();
    expect((await render()).text).toBe('');
  } finally {
    localStorage.clear();
    Object.assign(backend.project, { repos: [], installed: undefined, noRepository: undefined, strays: undefined });
  }
});

test('with the poller, the desktop banner sends the person to the moving issues switch', async () => {
  const { MergeBanner } = await import('../src/github/MergeBanner');
  Object.assign(backend.project, { repos: [quietRepo], installed: true, noRepository: false, strays: [] });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  Object.defineProperty(window, '__KRNL_LOCAL__', { value: { token: 'local-launch' }, configurable: true });
  nativeCore({ pollStatus: () => ({ pause: null, repos: [{ id: 'repo-1', checkedAt: null, error: null }] }) });
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(MergeBanner, { projectId, projectName: 'Atlas' })));
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(host.textContent).toContain('moving issues is off for every repository connected to Atlas');
    });
    expect(host.textContent).not.toContain('pull request updates');
    expect(button(host, 'GitHub settings')).toBeDefined();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    Object.assign(backend.project, { repos: [], installed: undefined, noRepository: undefined, strays: undefined });
  }
});
