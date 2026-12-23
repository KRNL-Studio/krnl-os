// @vitest-environment happy-dom
import { afterEach, expect, test, vi } from 'vitest';

const boot = vi.fn();
const startLegal = vi.fn();
vi.mock('../src/boot', () => ({ boot }));
vi.mock('../src/startLegal', () => ({ startLegal }));
vi.mock('../src/lib/rise', () => ({ watchRouteRise: vi.fn() }));
vi.mock('../src/lib/chunkReload', () => ({ installChunkReload: vi.fn() }));

afterEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
});

test.each(['terms', 'privacy', 'refunds', 'contact', 'security', 'dpa'])(
  '/%s opens without starting the session probe',
  async (slug) => {
    history.replaceState(null, '', '/' + slug + '/?from=link');
    await import('../src/main');
    await vi.dynamicImportSettled();
    expect(boot).not.toHaveBeenCalled();
    expect(startLegal).toHaveBeenCalledWith(slug);
  },
);

test('a workspace link still starts the authenticated app', async () => {
  history.replaceState(null, '', '/w/workspace/inbox');
  await import('../src/main');
  await vi.dynamicImportSettled();
  expect(boot).toHaveBeenCalledOnce();
});
