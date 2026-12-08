// @vitest-environment happy-dom
import { act, createElement, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';

const phone = vi.hoisted(() => ({ on: false }));
vi.mock('../src/backend/react', () => ({ useMutation: () => vi.fn(), useQuery: () => undefined }));
vi.mock('../src/lib/reportError', () => ({ reportClientError: vi.fn() }));
vi.mock('../src/hooks/use-mobile', () => ({ useIsMobile: () => phone.on }));
vi.mock('../src/shell/workspace', () => ({ useWorkspace: () => ({ workspace: { _id: 'w' }, projects: [] }) }));

const { RunRow } = await import('../src/agents/RunRows');
const { ArchivedRow } = await import('../src/agents/AgentRows');
const { List } = await import('../src/components/ui/list-row');
type Run = import('../src/agents/model').Run;
type Archived = import('../src/agents/model').Archived;

const NOW = Date.UTC(2026, 11, 5, 12);
const run = (status: string, extra: Record<string, unknown> = {}) =>
  ({
    agent: { name: 'claude-code@rog' },
    run: { _id: status, status, prompt: 'Fix the flaky test', preamble: '', _creationTime: NOW - 120_000, ...extra },
  }) as unknown as Run;

let root: ReturnType<typeof createRoot> | undefined;
beforeAll(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true));
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = '';
  phone.on = false;
});

const draw = (row: ReactElement) => {
  const host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  act(() =>
    root!.render(
      createElement(
        List,
        { 'aria-label': 'Runs', 'density': 'two-line', 'columns': ['24px'], 'trailingColumns': ['56px'] },
        [row],
      ),
    ),
  );
  return host;
};
const runRow = (r: Run, canUse = true) =>
  createElement(RunRow, { key: 'r', r, now: NOW, canUse, onDetails: vi.fn(), onSelectedChange: vi.fn() });

test('a running row shows its device, the last step and how long it has run, and can be picked', () => {
  const host = draw(
    runRow(run('running', { device: 'rog', startedAt: NOW - 64 * 60_000, tail: 'one\nRunning tests\n' })),
  );
  const text = host.textContent ?? '';
  expect(text).toContain('rog');
  expect(text).toContain('Running tests');
  expect(text).not.toContain('Fix the flaky test');
  expect(host.querySelector('[data-slot=row-trailing] .font-mono')?.textContent).toBe('1h 04m');
  expect(host.querySelector('[data-slot=row-check]')).not.toBeNull();
  // Nothing waits on the viewer here, so nothing is orange.
  expect(host.querySelector('[data-slot=waiting-dot]')).toBeNull();
});

test('a queued row says why it waits, and someone without run access cannot pick it', () => {
  const host = draw(runRow(run('queued'), false));
  expect(host.textContent).toContain('Waiting for its device · Fix the flaky test');
  expect(host.querySelector('[aria-label=Queued]')).not.toBeNull();
  expect(host.querySelector('[data-slot=row-check]')).toBeNull();
});

test('an ended run cannot be picked, and a failed one says so beside the name', () => {
  const host = draw(runRow(run('failed', { endedAt: NOW - 60_000 })));
  expect(host.querySelector('[data-slot=row-check]')).toBeNull();
  expect(host.textContent).toContain('Failed');
  expect(host.textContent).toContain('Fix the flaky test');
});

test('an archived agent has a named Restore on its row, an icon on a phone', () => {
  const a = { name: 'Scout', archivedAt: NOW - 60_000, by: 'Rohit', runsAs: 'claude-code@rog' } as unknown as Archived;
  const restore = vi.fn();
  let host = draw(createElement(ArchivedRow, { key: 'a', a, restore }));
  expect(host.textContent).toContain('by Rohit · runs as claude-code@rog');
  const button = host.querySelector<HTMLButtonElement>('button[aria-label="Restore: Scout"]');
  expect(button?.textContent).toContain('Restore');
  act(() => button!.click());
  expect(restore).toHaveBeenCalledOnce();
  act(() => root?.unmount());
  phone.on = true;
  host = draw(createElement(ArchivedRow, { key: 'a', a, restore }));
  expect(host.querySelector('button[aria-label="Restore: Scout"]')?.textContent).toBe('');
});
