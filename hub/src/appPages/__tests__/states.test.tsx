// @vitest-environment happy-dom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { getFunctionName } from 'convex/server';
import { ConvexError } from 'convex/values';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { forgetMissing } from '../missing';
import { WorkspaceContext, type WorkspaceData } from '@/shell/workspace';
import type { Perms } from '@/shell/access';

/* The backend as create.test.tsx stands it in; every question nobody answered is a function it lacks. */
type Answer = { value?: unknown; error?: Error };
const answers = new Map<string, Answer>();
const mutations = new Map<string, ReturnType<typeof vi.fn>>();
const keyOf = (name: string, args: unknown) => `${name}|${JSON.stringify(args)}`;
const answer = (name: string, args: unknown, a: Answer) => answers.set(keyOf(name, args), a);
const current = (name: string, args: unknown) => {
  const key = keyOf(name, args);
  if (!answers.has(key)) answers.set(key, { error: new Error(`Could not find public function for '${name}'`) });
  const got = answers.get(key)!;
  return { value: got.value, error: got.error ?? null, loaded: true };
};
const client = { subscribe: () => () => {}, current };
vi.mock('convex/react', () => ({
  useConvex: () => client,
  useQuery: (ref: unknown, args: unknown) =>
    args === 'skip' ? undefined : answers.get(keyOf(getFunctionName(ref as never), args))?.value,
  useMutation: (ref: unknown) => {
    const name = getFunctionName(ref as never);
    if (!mutations.has(name))
      mutations.set(
        name,
        vi.fn(async () => ({})),
      );
    return mutations.get(name);
  },
}));

const { NewAppPageDialog } = await import('../NewAppPageDialog');
const { AppPagesAvailableProvider } = await import('../available');

const WS = 'w1';
const EDIT: Perms = { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'edit' };
const w = {
  workspace: { _id: WS, name: 'Home', color: '#888888' },
  me: { role: 'member' },
  perms: EDIT,
  projects: [],
  channels: [],
  folders: [],
} as unknown as WorkspaceData;

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  // Each test is a backend of its own: what an earlier one lacked says nothing here.
  forgetMissing();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  answers.clear();
  mutations.clear();
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function render(children: ReactNode) {
  await act(async () =>
    root.render(
      <MemoryRouter>
        <WorkspaceContext value={w}>
          <AppPagesAvailableProvider workspaceId={WS}>{children}</AppPagesAvailableProvider>
        </WorkspaceContext>
      </MemoryRouter>,
    ),
  );
}

describe('the New app page dialog while templates load or fail', () => {
  test('a template list that failed to load says so, not that there are no templates', async () => {
    answer(
      'templates:list',
      { workspaceId: WS },
      { error: new ConvexError({ code: 'unavailable', message: 'You are offline.' }) },
    );
    await render(<NewAppPageDialog open onOpenChange={() => {}} place={{}} />);
    const alert = document.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('The templates could not be read: You are offline.');
    expect(document.body.textContent).not.toContain('No templates can be installed here.');
  });

  test('a backend without templates still says none can be installed', async () => {
    await render(<NewAppPageDialog open onOpenChange={() => {}} place={{}} />);
    expect(document.body.textContent).toContain('No templates can be installed here.');
  });

  test('loading templates is announced as a status', async () => {
    client.current = (name: string, args: unknown) =>
      name === 'templates:list' ? { value: undefined, error: null, loaded: false } : current(name, args);
    try {
      await render(<NewAppPageDialog open onOpenChange={() => {}} place={{}} />);
      const status = [...document.querySelectorAll('[role="status"]')].map((s) => s.textContent);
      expect(status).toContain('Loading templates…');
    } finally {
      client.current = current;
    }
  });
});
