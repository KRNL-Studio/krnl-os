// @vitest-environment happy-dom
// The database Templates sheet: New template makes one template however fast it is clicked, and a failed delete
// keeps the confirmation open instead of closing it as if it had worked.
import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import { getFunctionName, type FunctionReference } from 'convex/server';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';

const calls = vi.hoisted(() => ({ save: vi.fn(), remove: vi.fn() }));
vi.mock('../src/backend/react', () => ({
  useQuery: (ref: FunctionReference<'query'>) =>
    getFunctionName(ref) === 'databaseTemplates:list' ? [{ _id: 't1', name: 'Bug', values: {} }] : undefined,
  useMutation: (ref: FunctionReference<'mutation'>) => {
    const name = getFunctionName(ref);
    if (name === 'databaseTemplates:save') return calls.save;
    if (name === 'databaseTemplates:remove') return calls.remove;
    return vi.fn();
  },
}));
vi.mock('../src/auth', () => ({ useAuth: () => ({ getAccessToken: async () => '' }) }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

const { TemplateMenu } = await import('../src/databases/Templates');
const { TooltipProvider } = await import('../src/components/ui/tooltip');
type Actions = import('../src/databases/Templates').TemplateActions;

let root: ReturnType<typeof createRoot>;
beforeAll(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true));
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = '';
  calls.save.mockReset();
  calls.remove.mockReset();
});

const button = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === name);

const openSheet = async () => {
  const actions = createRef<Actions>();
  root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () =>
    root.render(
      createElement(
        TooltipProvider,
        null,
        createElement(TemplateMenu, {
          database: { _id: 'd1', workspaceId: 'w1' } as never,
          create: () => {},
          creating: false,
          ref: actions,
        }),
      ),
    ),
  );
  await act(async () => actions.current!.manage());
};

test('a double click on New template makes one template', async () => {
  calls.save.mockReturnValue(new Promise(() => {}));
  await openSheet();
  await act(async () => {
    button('New template')!.click();
    button('New template')!.click();
  });
  expect(calls.save).toHaveBeenCalledTimes(1);
});

test('a failed delete keeps the confirmation open', async () => {
  calls.remove.mockRejectedValue(new Error('No access'));
  await openSheet();
  await act(async () => button('Delete')!.click());
  await act(async () => button('Delete template')!.click());
  expect(calls.remove).toHaveBeenCalledTimes(1);
  expect(document.querySelector('[role=alertdialog]')).not.toBeNull();
});
