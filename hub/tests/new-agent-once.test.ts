// @vitest-environment happy-dom
// Creating an agent asks once. A double click or a second Enter used to send a second create, which failed on the
// name the first had just taken and showed an error for an agent that was made.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const create = vi.hoisted(() => vi.fn(() => new Promise(() => {})));
const host = {
  member: { _id: 'm1', kind: 'agent', name: 'claude-code@rog', agent: { keyId: 'k1' } },
  status: { runner: true },
};
vi.mock('../src/backend/react', () => ({ useMutation: () => create, useQuery: () => [host] }));
vi.mock('../src/shell/workspace', () => ({ useWorkspace: () => ({ workspace: { _id: 'w1' } }) }));

const { NewAgent } = await import('../src/agents/NewAgent');

let root: ReturnType<typeof createRoot>;
let mount: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  mount = document.body.appendChild(document.createElement('div'));
  root = createRoot(mount);
  create.mockClear();
});

afterEach(async () => {
  await act(() => root.unmount());
  mount.remove();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

test('submitting twice while the first create is on its way sends one', async () => {
  await act(() => root.render(createElement(NewAgent, { onClose: () => {}, onConnect: () => {} })));
  const name = document.querySelector<HTMLInputElement>('#agent-name')!;
  await act(async () => {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    set.call(name, 'Scout');
    name.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const form = document.querySelector('form')!;
  await act(async () => {
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  expect(create).toHaveBeenCalledTimes(1);
  const button = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Create agent')!;
  expect(button.disabled).toBe(true);
});
