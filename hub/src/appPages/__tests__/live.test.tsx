// @vitest-environment happy-dom
// What an app shows while its answers are on their way, when they change, and when they cannot be had.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { UiAsk, UiDataSource } from '@/components/intelligent-ui';
import type { Id } from '../../../shared/api';
import { MAX_ASKS, type AskArgs, type AskReply } from '../live';

type Result = { status: 'ok'; value: AskReply } | { status: 'loading' } | { status: 'missing' } | { status: 'error'; error: Error };
let result: (args: AskArgs) => Result;
const asked: (AskArgs | 'skip')[] = [];
vi.mock('../useOptionalQuery', () => ({ useOptionalQuery: (_: unknown, args: AskArgs | 'skip') => (asked.push(args), args === 'skip' ? { status: 'loading' } : result(args)) }));
vi.mock('convex/react', () => ({ useQuery: () => [] }));
const { AnswersWorkspace, LiveAnswers } = await import('../LiveAnswers');

const ask = (n: number): UiAsk => ({ databaseId: 'db', rows: { limit: n } }) as unknown as UiAsk;
const replies = new Map<string, Result>();
/** The same reply each time it is asked, as a live query gives it. */
const found = (args: AskArgs): Result => {
  const key = JSON.stringify(args.asks);
  if (!replies.has(key))
    replies.set(key, { status: 'ok', value: { databases: { db: { name: `Things ${args.asks.length}`, properties: [], rows: 3 } }, labels: {}, answers: args.asks.map(() => ({ matched: 3, values: [3], used: [] })) } });
  return replies.get(key)!;
};
const says = (asks: UiAsk[]) => (source: UiDataSource) => <p>{asks.map((a) => (source.isPending?.('db') ? 'waiting' : source.answer(a, { today: '2026-12-10', locale: 'en-IN' }) ? 'answered' : 'on its way')).join(' ') || 'nothing asked'}</p>;

let root: Root;
let host: HTMLDivElement;
const show = (asks: UiAsk[], more: { meanwhile?: UiDataSource; failed?: UiDataSource } = {}) =>
  act(async () =>
    root.render(
      <AnswersWorkspace.Provider value={'w' as Id<'workspaces'>}>
        <LiveAnswers asks={asks} today="2026-12-10" {...more}>
          {says(asks)}
        </LiveAnswers>
      </AnswersWorkspace.Provider>,
    ),
  );

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  asked.length = 0;
  replies.clear();
  result = found;
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

test('a page asks everything in one call, and a very long one in as many as the core takes', async () => {
  await show([ask(1), ask(2), ask(1)]);
  expect(new Set(asked.map((a) => a !== 'skip' && a.asks.length))).toEqual(new Set([2]));
  expect(host.textContent).toBe('answered answered answered');
  asked.length = 0;
  const many = Array.from({ length: MAX_ASKS + 4 }, (_, i) => ask(i));
  await show(many);
  expect(new Set(asked.map((a) => a !== 'skip' && a.asks.length))).toEqual(new Set([MAX_ASKS, 4]));
  expect(host.textContent).not.toContain('on its way');
});

test('changed questions keep what is drawn until their own answers are here', async () => {
  await show([ask(1)]);
  result = (args) => (args.asks.length === 2 ? { status: 'loading' } : found(args));
  await show([ask(1), ask(2)]);
  expect(host.querySelector('[role="status"]')).toBeNull();
  expect(host.textContent).toBe('answered on its way');
  result = found;
  await show([ask(1), ask(2)]);
  expect(host.textContent).toBe('answered answered');
});

test('it says why when the answers cannot be had, unless the caller has something to draw', async () => {
  result = () => ({ status: 'error', error: new Error('Too many questions') });
  await show([ask(1)]);
  expect(host.querySelector('[role="alert"]')!.textContent).toContain('This app\'s data could not be read');
  const failed: UiDataSource = { getDatabase: () => undefined, isPending: () => true, answer: () => undefined };
  await show([ask(1)], { failed });
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.textContent).toBe('waiting');
});

test('the first answers are waited for with a skeleton, or with what the caller has meanwhile', async () => {
  result = () => ({ status: 'loading' });
  await show([ask(1)]);
  expect(host.querySelector('[role="status"]')!.textContent).toBe("Reading this app's data");
  await show([ask(1)], { meanwhile: { getDatabase: () => undefined, isPending: () => true, answer: () => undefined } });
  expect(host.textContent).toBe('waiting');
});
