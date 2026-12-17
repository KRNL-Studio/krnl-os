// New project warms the project page's code as its dialog opens (new-project-prefetch.test.ts). A person who has
// asked the browser to save data gets it when the page opens instead, not on the chance that they press Create.
import { afterEach, expect, test, vi } from 'vitest';
import { prefetchProject } from '../src/lib/prefetch';

const loaded = vi.hoisted(() => vi.fn());
vi.mock('../src/pages/Project', () => {
  loaded();
  return {};
});

afterEach(() => vi.unstubAllGlobals());

test('the project page is not fetched ahead when the browser is saving data', async () => {
  vi.stubGlobal('navigator', { connection: { saveData: true } });
  prefetchProject();
  await vi.dynamicImportSettled();
  expect(loaded).not.toHaveBeenCalled();

  vi.stubGlobal('navigator', { connection: { saveData: false } });
  prefetchProject();
  await vi.dynamicImportSettled();
  expect(loaded).toHaveBeenCalledOnce();
});
