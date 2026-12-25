// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';

type Answer = { value: unknown; error: Error | null; loaded: boolean };
const LOADING: Answer = { value: undefined, error: null, loaded: false };
const core = vi.hoisted(() => ({ answer: undefined as unknown, asked: [] as unknown[], tell: () => {} }));
const client = {
  subscribe: (name: string, args: unknown, changed: () => void) => {
    core.asked.push([name, args]);
    core.tell = changed;
    return () => {};
  },
  current: () => core.answer,
};
vi.mock('../src/backend/react', () => ({ useMutation: () => vi.fn(), useQuery: () => undefined, useConvex: () => client }));
vi.mock('../src/lib/reportError', () => ({ reportClientError: vi.fn() }));
vi.mock('../src/shell/workspace', () => ({ useWorkspace: () => ({ workspace: { _id: 'w' }, projects: [] }) }));

const { RunDetails } = await import('../src/agents/RunRows');
type Run = import('../src/agents/model').Run;

const WHOLE = `first line\n${'work\n'.repeat(200)}last line`;
const END = WHOLE.slice(-300);
const run = (status: string, extra: Record<string, unknown>) =>
  ({
    agent: { name: 'claude-code@rog' },
    requestedBy: 'Rohan',
    run: { _id: 'r1', status, prompt: 'Fix the flaky test', preamble: '', _creationTime: 0, ...extra },
  }) as unknown as Run;

let root: ReturnType<typeof createRoot> | undefined;
beforeAll(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true));
beforeEach(() => {
  vi.useFakeTimers();
  core.answer = LOADING;
  core.asked = [];
  root = createRoot(document.body.appendChild(document.createElement('div')));
});
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = '';
  vi.useRealTimers();
});

const show = (r: Run) =>
  act(() => root!.render(createElement(MemoryRouter, null, createElement(RunDetails, { r, onClose: vi.fn() }))));
const answer = (a: Partial<Answer>) =>
  act(() => {
    core.answer = { ...LOADING, ...a };
    core.tell();
  });
const text = () => document.querySelector('pre')?.textContent;
const note = () => document.querySelector('[role=status]')?.textContent;

test('the details of an ended run ask for the output the list cut, and show all of it', () => {
  show(run('done', { tail: END, tailCut: true }));
  expect(core.asked).toEqual([['runs:output', { runId: 'r1' }]]);
  expect(text()).toBe(END);
  expect(note()).toBeUndefined();
  act(() => void vi.runOnlyPendingTimers());
  expect(note()).toBe('The rest of this output is on its way.');
  answer({ loaded: true, value: { tail: WHOLE } });
  expect(text()).toBe(WHOLE);
  expect(note()).toBeUndefined();
});

test('output the list sent whole is shown as it is, as an older core sends it', () => {
  show(run('done', { tail: WHOLE }));
  expect(core.asked).toEqual([]);
  expect(text()).toBe(WHOLE);
});

test('the details say so when the rest cannot be had', () => {
  show(run('failed', { tail: END, tailCut: true }));
  answer({ error: new Error('no') });
  expect(text()).toBe(END);
  expect(note()).toBe('The rest of this output could not be loaded.');
});

test('a run that ends while its output is open keeps what was there until the whole is here', () => {
  show(run('running', { tail: WHOLE.slice(0, 600) }));
  show(run('done', { tail: END, tailCut: true }));
  expect(text()).toBe(WHOLE.slice(0, 600));
  answer({ loaded: true, value: { tail: WHOLE } });
  expect(text()).toBe(WHOLE);
});
