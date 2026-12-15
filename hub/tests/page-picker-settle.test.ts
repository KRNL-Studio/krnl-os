// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

type Hit = { id: string; type: 'doc'; title: string; projectId: string };
const asked: string[] = [];
const answers = new Map<string, { page: Hit[]; isDone: boolean; continueCursor: string }>();
vi.mock('../src/backend/react', () => ({
  useQuery: (_: unknown, args: { q: string }) => {
    if (asked.at(-1) !== args.q) asked.push(args.q);
    return answers.get(args.q);
  },
}));

const { PagePicker } = await import('../src/knowledge/PagePicker');

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  asked.length = 0;
  answers.clear();
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const doc = (id: string, title: string): Hit => ({ id, type: 'doc', title, projectId: 'p1' });

async function type(value: string) {
  const input = host.querySelector('input')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

test('the page picker searches once typing pauses, and keeps the last results while the next load', async () => {
  answers.set('p', { page: [doc('d1', 'Pricing'), doc('d2', 'Plan')], isDone: true, continueCursor: '' });
  await act(() =>
    root.render(createElement(PagePicker, { workspaceId: 'w1' as never, label: 'Link a page', onSelect: () => {} })),
  );

  await type('p');
  expect(asked).toEqual([]);
  expect(host.textContent).toContain('Searching');
  await act(async () => void vi.advanceTimersByTime(250));
  expect(host.textContent).toContain('Pricing');
  await type('pl');
  await act(async () => void vi.advanceTimersByTime(100));
  await type('pla');
  await act(async () => void vi.advanceTimersByTime(100));
  await type('plan');
  // Typing has not paused yet: no search for each key, and the results already found stay.
  expect(asked).toEqual(['p']);
  expect(host.textContent).toContain('Pricing');

  await act(async () => void vi.advanceTimersByTime(250));
  expect(asked).toEqual(['p', 'plan']);
  // "plan" has not answered: the last results stay rather than "Searching…".
  expect(host.textContent).not.toContain('Searching');
  expect(host.textContent).toContain('Pricing');

  answers.set('plan', { page: [doc('d2', 'Plan')], isDone: true, continueCursor: '' });
  await type('plan ');
  await act(async () => void vi.advanceTimersByTime(250));
  expect(host.textContent).not.toContain('Pricing');
  expect(host.textContent).toContain('Plan');
});
