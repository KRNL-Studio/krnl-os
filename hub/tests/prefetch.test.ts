import { expect, test, vi } from 'vitest';
import { prefetchRoute } from '../src/lib/prefetch';

const imports = vi.hoisted(() => ({
  docPage: vi.fn(),
  docEditor: vi.fn(),
  blockNoteRender: vi.fn(),
}));

vi.mock('../src/docs/DocPage', () => {
  imports.docPage();
  return {};
});
vi.mock('../src/docs/DocEditor', () => {
  imports.docEditor();
  return {};
});
vi.mock('../src/docs/BlockNoteRender', () => {
  imports.blockNoteRender();
  return {};
});

test('only workspace document routes prefetch the document editor', async () => {
  prefetchRoute('/docs/billing');
  prefetchRoute('/docs/export');
  prefetchRoute('/legal/docs/billing');
  prefetchRoute('/legal/docs/export');
  await vi.dynamicImportSettled();
  for (const load of Object.values(imports)) expect(load).not.toHaveBeenCalled();

  prefetchRoute('/w/verify/docs/launch-plan');
  await vi.dynamicImportSettled();
  for (const load of Object.values(imports)) expect(load).toHaveBeenCalledOnce();
});

const inbox = vi.hoisted(() => vi.fn());
vi.mock('../src/inbox/Inbox', () => {
  inbox();
  return {};
});

test('a signed-in visit to / still warms the inbox', async () => {
  prefetchRoute('/');
  await vi.dynamicImportSettled();
  expect(inbox).toHaveBeenCalledOnce();
});
