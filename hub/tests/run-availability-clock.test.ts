// @vitest-environment happy-dom
// Run availability changes with time alone (quotas recover), so it is asked again every minute. It used to put the
// minute in its arguments, which made a new, empty query each minute: the answer vanished until the new one came
// back, so access badges blinked and the summon dialog's pick could change. Now the arguments stay the same and the
// query is refreshed in place.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const asked = vi.hoisted(() => [] as unknown[]);
const refresh = vi.hoisted(() => vi.fn());
vi.mock('../src/backend/react', () => ({
  useConvex: () => ({ refresh }),
  useQuery: (_ref: unknown, args: unknown) => {
    asked.push(args);
    return [];
  },
}));
vi.mock('../src/shell/workspace', () => ({
  useWorkspace: () => ({ workspace: { _id: 'w1' }, perms: {} }),
  useProject: () => undefined,
  atLeast: () => true,
}));

const { useRunAvailability } = await import('../src/agents/useRunAvailability');

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  asked.length = 0;
  refresh.mockClear();
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function Probe() {
  useRunAvailability();
  return null;
}

test('availability keeps one set of arguments and is refreshed in place each minute', async () => {
  await act(() => root.render(createElement(Probe)));
  await act(async () => {
    vi.advanceTimersByTime(3 * 60_000 + 1);
  });
  expect(new Set(asked.map((a) => JSON.stringify(a)))).toEqual(new Set([JSON.stringify({ workspaceId: 'w1' })]));
  expect(refresh).toHaveBeenCalledTimes(3);
  expect(refresh.mock.calls[0][1]).toEqual({ workspaceId: 'w1' });
});
