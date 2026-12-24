// A page without the library behind live changes would never hear of one, and say nothing. So it is asked for until it comes.
import { afterEach, expect, test, vi } from 'vitest';
import { realtimeLibrary } from '../src/backend/realtime';
import { reloadForUpdate } from '../src/lib/chunkReload';

let lost = 0;
vi.mock('@supabase/realtime-js', () => {
  if (lost-- > 0) throw new Error('Failed to fetch dynamically imported module: realtime.js');
  return { RealtimeClient: class {} };
});
vi.mock('../src/lib/chunkReload', () => ({ isChunkError: () => true, reloadForUpdate: vi.fn() }));

afterEach(() => {
  vi.useRealTimers();
  vi.mocked(reloadForUpdate).mockClear();
});

test('a library that does not come is asked for again, and a reload too, until the client closes', async () => {
  vi.useFakeTimers();
  lost = 2;
  const life = new AbortController();
  const library = realtimeLibrary(life.signal);
  for (const [tries, wait] of [
    [1, 1_000],
    [2, 2_000],
  ]) {
    await vi.waitFor(() => expect(reloadForUpdate).toHaveBeenCalledTimes(tries));
    await vi.advanceTimersByTimeAsync(wait);
  }
  expect((await library)?.RealtimeClient).toBeTypeOf('function');
  expect(reloadForUpdate).toHaveBeenCalledTimes(2);
});

test('a client that has closed stops asking', async () => {
  const life = new AbortController();
  life.abort();
  expect(await realtimeLibrary(life.signal)).toBeNull();
});
