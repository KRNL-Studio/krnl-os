import { getFunctionName as name } from 'convex/server';
import { expect, test, vi } from 'vitest';
import { prefetchData, prefetchRoute } from '../src/lib/prefetch';
import { newId } from './core';

const imports = vi.hoisted(() => ({
  docPage: vi.fn(),
  docEditor: vi.fn(),
  blockNoteRender: vi.fn(),
}));

const library = vi.hoisted(() => vi.fn());
vi.mock('../src/docs/DocsPage', () => {
  library();
  return {};
});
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

test('only workspace document routes prefetch the document editor, and the library it opens in', async () => {
  prefetchRoute('/docs/billing');
  prefetchRoute('/docs/export');
  prefetchRoute('/legal/docs/billing');
  prefetchRoute('/legal/docs/export');
  await vi.dynamicImportSettled();
  for (const load of Object.values(imports)) expect(load).not.toHaveBeenCalled();

  prefetchRoute('/w/verify/docs/launch-plan');
  await vi.dynamicImportSettled();
  for (const load of Object.values(imports)) expect(load).toHaveBeenCalledOnce();
  expect(library).toHaveBeenCalledOnce();
});

test('a place with the name of something every object has is no page', async () => {
  for (const place of ['constructor', 'toString', '__proto__']) await expect(prefetchRoute(`/w/verify/${place}`)).resolves.toEqual([]);
});

const today = vi.hoisted(() => vi.fn());
vi.mock('../src/today/Today', () => {
  today();
  return {};
});

test('a signed-in visit to / still warms Today', async () => {
  prefetchRoute('/');
  await vi.dynamicImportSettled();
  expect(today).toHaveBeenCalledOnce();
});

const WORKSPACE = 'm570pc2nfafw9t8e6dc7v8p7xg8kc000';
const ISSUE = 'k170pc2nfafw9t8e6dc7v8p7xg8kc000';
/** The names of what a path asks for. */
function asked(path: string) {
  const names: string[] = [];
  prefetchData({ prefetch: (ref: never) => names.push(name(ref)) }, path);
  return names;
}

test("the data for a link is asked for only when its workspace id is a workspace's", () => {
  // A mistyped link, or a project's id in the workspace's place, made a call the core refuses with an error.
  expect(asked(`/w/${WORKSPACE}/inbox`)).toContain('inbox:list');
  expect(asked('/w/kh71ghr15d8y1v8f626pp8hqsdzetr1b/inbox')).toEqual([]);
  expect(asked('/w/not-an-id/inbox')).toEqual([]);
});

test('an issue is asked for with its list, in a project and in My issues, and only when its id is an issue\'s', () => {
  const project = `/w/${WORKSPACE}/p/kh71ghr15d8y1v8f626pp8hqsdzetr1b/issues`;
  const parts = ['issues:get', 'issues:activity', 'members:mentionable'];
  expect(asked(`${project}/${ISSUE}`)).toEqual(expect.arrayContaining(['workspaces:get', 'issues:list', ...parts]));
  expect(asked(`/w/${WORKSPACE}/my-issues/kh71ghr15d8y1v8f626pp8hqsdzetr1b/${ISSUE}`)).toEqual(expect.arrayContaining(['issues:mine', ...parts]));
  expect(asked(`${project}/${WORKSPACE}`)).not.toContain('issues:get');
  expect(asked(project)).not.toContain('issues:get');
});

test("a project's first page and its Issues ask for the same list, so going between them waits for nothing", () => {
  const list = (path: string) => {
    const args: unknown[] = [];
    prefetchData({ prefetch: (ref: never, a: unknown) => name(ref) === 'issues:list' && args.push(a) }, path);
    return args;
  };
  const project = `/w/${WORKSPACE}/p/kh71ghr15d8y1v8f626pp8hqsdzetr1b`;
  expect(list(project)).toHaveLength(1);
  expect(list(project)).toEqual(list(`${project}/issues`));
});

test('Chat with no channel named opens #general once the workspace is here', () => {
  const channels = [{ _id: 'a', name: 'design', projectId: 'p' }, { _id: 'b', name: 'random' }, { _id: 'c', name: 'general' }];
  expect(asked(`/w/${WORKSPACE}/chat`)).not.toContain('messages:list');
  const seen: unknown[] = [];
  prefetchData({ prefetch: (ref: never, args: { channelId?: string }) => name(ref) === 'messages:list' && seen.push(args.channelId), current: () => ({ value: { channels } }) }, `/w/${WORKSPACE}/chat`);
  expect(seen).toEqual(['c']);
});

test('a doc and a database ask for the names of members, not for the list each agent heartbeat changes', () => {
  for (const page of [`docs/${newId(10005)}`, `databases/${newId(10110)}`]) {
    const names = asked(`/w/${WORKSPACE}/${page}`);
    expect(names, page).toContain('members:mentionable');
    expect(names, page).not.toContain('members:list');
  }
});

vi.mock('../src/agents/AgentsPage', () => {
  throw new TypeError('Failed to fetch dynamically imported module: /assets/AgentsPage-abc.js');
});

test('a failed prefetch reaches no handler that would arm a reload', async () => {
  // Offline, or just after a deploy, a pointer passing over a link failed its prefetch, and the failure armed a full
  // reload that could throw away what someone was typing. Only opening the page should surface the failure.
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
