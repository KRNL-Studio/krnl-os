// @vitest-environment happy-dom
// A relation cell's picker asks the server once typing pauses, not on every key, and keeps the rows it shows
// while the next search loads.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

type Page = { rows: { id: string; title: string }[]; cursor: string | null };
const asked: string[] = [];
const answers = new Map<string, Page>();
vi.mock('../src/backend/react', () => ({
  useQuery: (_: unknown, args: 'skip' | { search: string }) => {
    if (args === 'skip') return undefined;
    if (asked.at(-1) !== args.search) asked.push(args.search);
    return answers.get(args.search);
  },
}));

const { RelationCell } = await import('../src/databases/RelationCell');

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

async function type(value: string) {
  const input = document.querySelector<HTMLInputElement>('input[aria-label="Search related rows"]')!;
  expect(input).not.toBeNull();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
const pause = (ms: number) => act(async () => void vi.advanceTimersByTime(ms));

test('the relation picker searches once typing pauses, and keeps its rows while the next load', async () => {
  answers.set('', {
    rows: [
      { id: 'r1', title: 'Acme' },
      { id: 'r2', title: 'Globex' },
    ],
    cursor: null,
  });
  const property = { id: 'p', name: 'Client', type: 'relation', settings: { relation: { databaseId: 'db2' } } };
  await act(() =>
    root.render(
      createElement(
        MemoryRouter,
        null,
        createElement(RelationCell, { property: property as never, value: [], editable: true, commit: () => {} }),
      ),
    ),
  );
  await act(async () => document.querySelector<HTMLElement>('[aria-label="Edit Client"]')!.click());
  expect(asked).toEqual(['']);
  expect(document.body.textContent).toContain('Acme');

  await type('g');
  await pause(100);
  await type('gl');
  await pause(100);
  await type('glo');
  // Typing has not paused: no search per key, and the rows already shown stay.
  expect(asked).toEqual(['']);
  expect(document.body.textContent).toContain('Acme');

  await pause(250);
  expect(asked).toEqual(['', 'glo']);
  // "glo" has not answered yet: the last rows stay rather than the list emptying.
  expect(document.body.textContent).toContain('Acme');

  answers.set('glob', { rows: [{ id: 'r2', title: 'Globex' }], cursor: null });
  await type('glob');
  await pause(250);
  expect(document.body.textContent).not.toContain('Acme');
  expect(document.body.textContent).toContain('Globex');
});
