import { expect, test, vi } from 'vitest';
import { prefetchData, prefetchRoute } from '../src/lib/prefetch';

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

test("the data for a link is asked for only when its workspace id is a workspace's", () => {
  // A mistyped link, or a project's id in the workspace's place, made a call both backends refuse with an error.
  const asked: string[] = [];
  const client = { prefetch: (_ref: unknown, args: { workspaceId?: string }) => args.workspaceId && asked.push(args.workspaceId) };
  prefetchData(client, '/w/m570pc2nfafw9t8e6dc7v8p7xg8kc000/inbox');
  prefetchData(client, '/w/kh71ghr15d8y1v8f626pp8hqsdzetr1b/inbox');
  prefetchData(client, '/w/not-an-id/inbox');
  expect(asked).toEqual(['m570pc2nfafw9t8e6dc7v8p7xg8kc000']);
});

vi.mock('../src/agents/AgentsPage', () => {
  throw new TypeError('Failed to fetch dynamically imported module: /assets/AgentsPage-abc.js');
});

test('a prefetch that fails is dropped: it reaches no handler that would arm a reload', async () => {
  // Offline, or just after a deploy, a pointer passing over a link failed its prefetch, and the failure armed a full
  // reload that could throw away what someone was typing. Opening the page asks again, and that failure is heard.
  const unhandled = vi.fn();
  process.on('unhandledRejection', unhandled);
  try {
    prefetchRoute('/w/verify/agents');
    await vi.dynamicImportSettled();
    await new Promise((r) => setImmediate(r));
    expect(unhandled).not.toHaveBeenCalled();
  } finally {
    process.off('unhandledRejection', unhandled);
  }
});
